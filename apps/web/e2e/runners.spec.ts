import { expect, test, type Locator, type Page } from "@playwright/test";
import { ENROLLING_CODE, fakeBoard, TOKEN } from "./board.js";

/** The time `ms` from now. */
function fromNow(ms: number): string {
  return new Date(Date.now() + ms).toISOString();
}

/** A runner row's cells, one a column. */
function cellsOf(row: Locator): Locator {
  // The OS, the version, the capabilities, and the projects sit in one `contents` box, cells of the
  // row's grid on one line and one cell under the name on two.
  return row.locator(":scope > :not(.contents), :scope > .contents > *");
}

/**
 * Stops the page's clock, installed before the page loaded, so its timers fire only as the test
 * moves it on: two presses `runFor(ms)` apart are that far apart on it, however slow the machine.
 * It stops a few seconds ahead of the page's own time, which runs on while the test asks, since
 * it stops no earlier than the time it has reached.
 */
async function stopClock(page: Page): Promise<void> {
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 5_000);
}

test("a runner's link signs in with GitHub, comes back to the runner, and approves it", async ({
  page,
}) => {
  const board = await fakeBoard(page, { enrolling: true, github: true, signedOut: true });
  await page.goto(`/runners?code=${ENROLLING_CODE}`);

  // Signing in leaves for GitHub with the address to come back to.
  const github = page.getByRole("link", { name: "Sign in with GitHub" });
  await expect(github).toHaveAttribute(
    "href",
    `/auth/github?next=${encodeURIComponent(`/runners?code=${ENROLLING_CODE}`)}`,
  );

  // The server sends the browser back with the sign-in in the fragment, which the interface keeps
  // and drops from the address. It arrives from GitHub, so as a new document.
  await page.goto("about:blank");
  await page.goto(`/runners?code=${ENROLLING_CODE}#session=${TOKEN}`);
  await expect(page.getByRole("heading", { name: "Runners" })).toBeVisible();
  expect(new URL(page.url()).hash).toBe("");
  expect(await page.evaluate(() => localStorage.getItem("stellaris.token"))).toBe(TOKEN);
  // The Runners tab is the view's, with the runners waiting counted.
  const runners = page.getByRole("navigation", { name: "Status" }).getByRole("link", {
    name: "Runners, 1 waiting for approval",
  });
  await expect(runners).toHaveAttribute("aria-current", "page");
  await expect(runners).toContainText("1");
  await expect(page.getByRole("region", { name: "Governance" })).not.toContainText("runners");

  const form = page.getByRole("form", { name: "Approve Studio.local" });
  await expect(page.getByText(ENROLLING_CODE)).toBeVisible();
  // The society has a runner called studio already.
  await expect(form.getByLabel("Runner name")).toHaveValue("studio-2");
  await form.getByLabel("Runner name").fill("studio-mac");
  await form.getByRole("button", { name: "Approve" }).click();

  await expect(page.getByRole("list", { name: "Waiting for approval" })).toHaveCount(0);
  expect(board.writes).toEqual([
    { path: `/api/enrollments/${ENROLLING_CODE}/approve`, body: { name: "studio-mac" } },
  ]);
  await expect(
    page
      .getByRole("navigation", { name: "Status" })
      .getByRole("link", { name: "Runners", exact: true }),
  ).toBeVisible();
});

for (const late of ["enrollments", "runners"] as const) {
  test(`the suggested name skips the society's runners when the ${late} answer last`, async ({
    page,
  }) => {
    await fakeBoard(page, { enrolling: true });
    const { promise: held, resolve: answer } = Promise.withResolvers<void>();
    // Registered after the fake board, so it answers first and holds one list back.
    await page.route(`**/api/${late}`, async (route) => {
      await held;
      await route.fallback();
    });
    await page.goto("/runners");
    const name = page.getByRole("form", { name: "Approve Studio.local" }).getByLabel("Runner name");
    if (late === "runners") {
      // Until the runners are known, nothing is taken.
      await expect(page.getByText("Reading the runners…")).toBeVisible();
      await expect(name).toHaveValue("studio");
    } else {
      await expect(
        page.getByRole("list", { name: "Registered" }).getByRole("listitem"),
      ).toHaveCount(3);
      await expect(name).toHaveCount(0);
    }
    answer();
    await expect(name).toHaveValue("studio-2");
  });
}

test("the suggested name follows the runners list as it changes, and a typed one stays", async ({
  page,
}) => {
  await fakeBoard(page, { enrolling: true });
  // Registered after the fake board, so they answer first: the runners as the test lists them, and
  // the board's event stream, which says a runner was added each time the test adds one.
  const names = ["pod", "studio"];
  await page.route("**/api/runners", (route) =>
    route.fulfill({
      json: names.map((name) => ({
        name,
        os: "linux",
        clis: ["claude"],
        capabilities: [],
        status: "connected",
      })),
    }),
  );
  let announce = Promise.withResolvers<void>();
  await page.route("**/api/events/stream**", async (route) => {
    await announce.promise;
    announce = Promise.withResolvers<void>();
    const event = {
      id: `01M3Q2EEEEEEEEEEEEEEEEEEE${names.length}`,
      ts: "2026-10-13T12:00:00.000Z",
      type: "runner.added",
      actor: "user",
      payload: { name: names.at(-1) },
    };
    await route.fulfill({
      contentType: "text/event-stream",
      body: `data: ${JSON.stringify(event)}\n\n`,
    });
  });
  const add = (runner: string): void => {
    names.push(runner);
    announce.resolve();
  };
  await page.goto("/runners");
  const rows = page.getByRole("list", { name: "Registered" }).getByRole("listitem");
  const form = page.getByRole("form", { name: "Approve Studio.local" });
  const name = form.getByLabel("Runner name");
  await expect(name).toHaveValue("studio-2");

  add("studio-2");
  await expect(rows).toHaveCount(3);
  await expect(name).toHaveValue("studio-3");

  await name.fill("mac-studio");
  add("studio-3");
  await expect(rows).toHaveCount(4);
  await expect(name).toHaveValue("mac-studio");
  // An emptied field is the user's too, so the suggestion does not come back to fill it.
  await name.fill("");
  add("studio-4");
  await expect(rows).toHaveCount(5);
  await expect(name).toHaveValue("");
  await expect(form.getByRole("button", { name: "Approve" })).toBeDisabled();
});

test("the Runners tab opens the runners view, and Esc closes the board", async ({ page }) => {
  await fakeBoard(page);
  await page.goto("/citizens");
  const runners = page.getByRole("navigation", { name: "Status" }).getByRole("link", {
    name: "Runners",
    exact: true,
  });
  await expect(runners).not.toHaveAttribute("aria-current", "page");
  await runners.click();
  await expect(page).toHaveURL("/runners");
  await expect(page.getByRole("heading", { name: "Runners" })).toBeVisible();
  await expect(
    page.getByText(
      "2 connected · 1 away · server v0.3.11 · 1 on another version · 1 without a git identity",
    ),
  ).toBeVisible();
  // One row each, in columns, connected first; a runner away says so in words, not a dot, one on
  // another release than the server's is marked, and so is one whose account has no git identity,
  // under its name, while one with an identity and one that never said, from before runners
  // checked, are not.
  const rows = page.getByRole("list", { name: "Registered" }).getByRole("listitem");
  await expect(rows).toHaveText([
    /^claude, codex\s*pod\s*no git user\.email\s*linux\s*v0\.3\.11\s*no projects\s*connected$/,
    /^claude\s*studio\s*darwin\s*v0\.3\.11\s*no projects\s*connected$/,
    /^claude\s*laptop\s*darwin\s*v0\.3\.10, not the server's v0\.3\.11\s*gpu\s*lab\s*away$/,
  ]);
  // Every row keeps the same eight cells, so each column holds the same thing; the runner's pause,
  // rename, and removal share the last.
  const cells = (row: number) => cellsOf(rows.nth(row));
  for (const row of [0, 1, 2]) {
    await expect(cells(row)).toHaveCount(8);
  }
  await expect(cells(2)).toHaveText([
    /claude/,
    "laptop",
    "darwin",
    /^v0\.3\.10/,
    "gpu",
    "lab",
    "away",
    "",
  ]);
  const controls = cells(2).nth(7).getByRole("button");
  await expect(controls).toHaveCount(3);
  await expect(controls.nth(0)).toHaveAccessibleName("Pause laptop");
  await expect(controls.nth(1)).toHaveAccessibleName("Rename laptop…");
  await expect(controls.nth(2)).toHaveAccessibleName("Remove laptop…");
  await expect(rows.nth(2).getByText("away")).toHaveClass(/text-amber-300/);
  await expect(rows.nth(2).getByText("v0.3.10")).toHaveClass(/text-amber-300/);
  await expect(rows.nth(0).getByText("v0.3.11")).not.toHaveClass(/text-amber-300/);
  const gap = cells(0).nth(1).getByText("no git user.email");
  await expect(gap).toHaveClass(/text-amber-300/);
  await expect(gap).toHaveAttribute("title", /carry an empty address or one git made up/);
  await expect(cells(1).nth(1)).toHaveText("studio");
  await expect(page.getByText("●")).toHaveCount(0);
  await expect(runners).toHaveAttribute("aria-current", "page");
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL("/");
});

test("the user pauses a runner, and one CLI on it apart from it, then resumes each", async ({
  page,
}) => {
  const board = await fakeBoard(page);
  // Registered after the fake board, so it answers first: the first change waits until the test
  // lets it go, as a slow board's would, and the rest are answered at once.
  const answer = Promise.withResolvers<void>();
  await page.route(/\/api\/runners\/[^/]+\/(pause|resume)/, async (route) => {
    await answer.promise;
    await route.fallback();
  });
  await page.goto("/runners");
  const rows = page.getByRole("list", { name: "Registered" }).getByRole("listitem");
  const pod = rows.nth(0);
  const state = cellsOf(pod).nth(6);
  await expect(state).toHaveText("connected");

  // A CLI's mark pauses that CLI on that runner alone, from the keyboard. It keeps the focus while
  // the change is on its way, takes no second press meanwhile, and the next key turns it back.
  const claude = pod.getByRole("button", { name: /^(Pause|Resume) claude on pod$/ });
  await claude.focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await expect(claude).toHaveAttribute("aria-disabled", "true");
  await expect(claude).toBeFocused();
  answer.resolve();
  await expect(claude).toHaveAccessibleName("Resume claude on pod");
  await expect(claude).toBeFocused();
  await expect(claude).toHaveAttribute("aria-disabled", "false");
  await expect(claude).toHaveClass(/opacity-30/);
  await expect(pod.getByRole("button", { name: "Pause codex on pod" })).not.toHaveClass(
    /opacity-30/,
  );
  await expect(state).toHaveText("claude paused");
  await expect(state).toHaveClass(/text-amber-300/);
  await expect(state).toHaveAttribute("title", /^connected; claude paused /);
  await expect(page.getByText("2 connected · 1 away · 1 paused ·")).toBeVisible();
  await expect(cellsOf(rows.nth(1)).nth(6)).toHaveText("connected");

  // The runner's own pause covers every CLI and keeps the CLI's apart.
  const whole = pod.getByRole("button", { name: /^(Pause|Resume) pod$/ });
  await whole.click();
  await expect(whole).toHaveAccessibleName("Resume pod");
  await expect(whole).toHaveAttribute("title", "Resume pod");
  await expect(state).toHaveText("paused");
  // A press counts once the last change is read back.
  await expect(whole).toHaveAttribute("aria-disabled", "false");
  await whole.click();
  await expect(whole).toHaveAccessibleName("Pause pod");
  await expect(state).toHaveText("claude paused");
  await expect(claude).toHaveAttribute("aria-disabled", "false");
  await claude.press("Enter");
  await expect(claude).toHaveAccessibleName("Pause claude on pod");
  await expect(claude).toBeFocused();
  await expect(state).toHaveText("connected");
  await expect(state).not.toHaveClass(/text-amber-300/);

  // An away runner can be paused too, so it takes no turns when it comes back.
  const laptop = rows.nth(2);
  await expect(claude).toHaveAttribute("aria-disabled", "false");
  await laptop.getByRole("button", { name: "Pause laptop" }).click();
  await expect(cellsOf(laptop).nth(6)).toHaveText("away · paused");

  // One write a press, the press made while one was on its way none.
  expect(board.writes).toEqual([
    { path: "/api/runners/pod/pause/claude", body: {} },
    { path: "/api/runners/pod/pause", body: {} },
    { path: "/api/runners/pod/resume", body: {} },
    { path: "/api/runners/pod/resume/claude", body: {} },
    { path: "/api/runners/laptop/pause", body: {} },
  ]);
});

test("the user renames a runner from its row, and the form says why the board refused", async ({
  page,
}) => {
  // desk is in a turn on pod, so the board refuses to rename pod.
  const board = await fakeBoard(page, { inFlight: true });
  await page.goto("/runners");
  const rows = page.getByRole("list", { name: "Registered" }).getByRole("listitem");
  const pod = rows.nth(0);
  const open = pod.getByRole("button", { name: "Rename pod…" });
  await expect(open).toHaveAttribute("aria-expanded", "false");
  await open.click();
  await expect(open).toHaveAttribute("aria-expanded", "true");
  const form = page.getByRole("form", { name: "Rename pod" });
  const field = form.getByRole("textbox", { name: "New name" });
  const rename = form.getByRole("button", { name: "Rename", exact: true });
  // The field holds the name, chosen, so typing replaces it; the name it has goes nowhere.
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("pod");
  await expect(rename).toBeDisabled();
  await page.keyboard.type("gpu-1");
  await rename.click();
  await expect(form.getByRole("alert")).toHaveText(
    "runner pod cannot be renamed while 1 turn(s) run or start there; pause it, and rename it once that ends",
  );
  await field.fill("studio");
  await field.press("Enter");
  await expect(form.getByRole("alert")).toHaveText("runner studio already exists");
  await field.fill("Studio Mac");
  await field.press("Enter");
  await expect(form.getByRole("alert")).toHaveText(
    '"Studio Mac" is no runner name: a name is 1 to 32 lowercase letters, digits, or hyphens, starting with a letter or digit',
  );
  await expect(cellsOf(pod).nth(1).getByText("pod", { exact: true })).toBeVisible();
  // Cancel closes the form, and the control it opened from has the focus again.
  await form.getByRole("button", { name: "Cancel" }).click();
  await expect(form).toHaveCount(0);
  await expect(open).toBeFocused();

  // laptop, where lab lives, takes its new name, and so does lab's line.
  const laptop = rows.nth(2);
  await laptop.getByRole("button", { name: "Rename laptop…" }).click();
  await page.keyboard.type("mac-mini");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("form")).toHaveCount(0);
  await expect(cellsOf(laptop).nth(1)).toHaveText("mac-mini");
  await expect(cellsOf(laptop).nth(5)).toHaveText("lab");
  await expect(laptop.getByRole("button", { name: "Rename mac-mini…" })).toBeFocused();
  await expect(laptop.getByRole("button", { name: "Pause mac-mini" })).toBeVisible();
  expect(board.writes.filter((write) => write.path.endsWith("/name"))).toEqual([
    { path: "/api/runners/pod/name", body: { name: "gpu-1" } },
    { path: "/api/runners/pod/name", body: { name: "studio" } },
    { path: "/api/runners/pod/name", body: { name: "Studio Mac" } },
    { path: "/api/runners/laptop/name", body: { name: "mac-mini" } },
  ]);
});

test("a refusal from the keyboard leaves the focus in the field, renaming or approving", async ({
  page,
}) => {
  // desk is in a turn on pod, so the board refuses to rename pod, and studio-mac asks to join.
  await fakeBoard(page, { inFlight: true, enrolling: true });
  // Registered after the fake board, so it answers first: each answer waits until the test lets
  // it go, as a slow board's would.
  let answer = Promise.withResolvers<void>();
  await page.route(/\/api\/(runners\/[^/]+\/name|enrollments\/[^/]+\/approve)$/, async (route) => {
    await answer.promise;
    await route.fallback();
  });
  await page.goto("/runners");
  const rows = page.getByRole("list", { name: "Registered" }).getByRole("listitem");
  await rows.nth(0).getByRole("button", { name: "Rename pod…" }).click();
  const form = page.getByRole("form", { name: "Rename pod" });
  const field = form.getByRole("textbox", { name: "New name" });
  const rename = form.getByRole("button", { name: "Rename", exact: true });
  await page.keyboard.type("gpu-1");
  // Tab to Rename, past Cancel, and press it: while the answer is on its way, both stay in the
  // tab order, and the focus waits in the field.
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(rename).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(form.getByRole("button", { name: "Renaming…" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  await expect(form.getByRole("button", { name: "Cancel" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  await expect(field).toBeFocused();
  answer.resolve();
  await expect(form.getByRole("alert")).toHaveText(/^runner pod cannot be renamed while/);
  await expect(rename).toHaveAttribute("aria-disabled", "false");
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("gpu-1");
  // The next key goes to the field, not to the page's ask box.
  await page.keyboard.press("Space");
  await expect(field).toHaveValue("gpu-1 ");
  await page.keyboard.press("Backspace");

  // Approving a waiting runner under a name a runner has is refused the same way.
  answer = Promise.withResolvers<void>();
  const approve = page.getByRole("form", { name: "Approve Studio.local" });
  const name = approve.getByLabel("Runner name");
  await name.fill("pod");
  await name.press("Tab");
  await page.keyboard.press("Tab");
  await expect(approve.getByRole("button", { name: "Approve" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(approve.getByRole("button", { name: "Deny" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  await expect(name).toBeFocused();
  answer.resolve();
  await expect(
    page.getByRole("list", { name: "Waiting for approval" }).getByRole("alert"),
  ).toHaveText("runner pod already exists");
  await expect(name).toBeFocused();
  await expect(name).toHaveValue("pod");
});

test("the user removes a runner from a red button in its row, with a line under the name that says what changes, and says why the board refused", async ({
  page,
}) => {
  // desk is pinned to pod and in a turn there; lab lives on laptop, and iphone, archived, did.
  const board = await fakeBoard(page, { inFlight: true, archived: true });
  await page.clock.install();
  await page.goto("/runners");
  const list = page.getByRole("list", { name: "Registered" });
  const rows = list.getByRole("listitem");
  await expect(rows).toHaveCount(3);
  const removals = () => board.writes.filter((write) => /^\/api\/runners\/[^/]+$/.test(write.path));

  // The bin turns into a red Remove in the same cell, in place of the row's controls, and a line
  // under the row says what it changes. It takes no press for its first moments, so a double click on the bin, its
  // second click 150 ms later on the page's clock and landing on the Remove, removes nothing.
  const laptop = rows.nth(2);
  const bin = laptop.getByRole("button", { name: "Remove laptop…" });
  const at = await bin.boundingBox();
  if (at === null) {
    throw new Error("the bin has no box");
  }
  await stopClock(page);
  await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2);
  await page.clock.runFor(150);
  await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2);
  const remove = laptop.getByRole("button", { name: "Remove laptop", exact: true });
  await expect(remove).toBeFocused();
  await expect(remove).toHaveText("Remove");
  // The user's muted red, read with the mouse off it.
  await page.mouse.move(0, 0);
  await expect(remove).toHaveCSS("background-color", "rgb(220, 63, 63)");
  // The line starts under the name, as a syncing runner's does, and is the button's description, so
  // a screen reader hears it with the button; no tooltip says it again.
  const changes = "Clears archived iphone · its token stops working";
  const line = laptop.getByRole("paragraph").filter({ hasText: changes });
  await expect(line).toHaveText(changes);
  const [lineAt, nameAt] = await Promise.all([
    line.boundingBox(),
    cellsOf(laptop).nth(1).boundingBox(),
  ]);
  expect(lineAt?.x).toBe(nameAt?.x);
  expect(lineAt?.y).toBeGreaterThan((nameAt?.y ?? 0) + (nameAt?.height ?? 0) - 1);
  await expect(remove).not.toHaveAttribute("title");
  await expect(remove).toHaveAccessibleDescription(changes);
  await expect(cellsOf(laptop)).toHaveCount(9);
  await expect(cellsOf(laptop).nth(7).getByRole("button")).toHaveCount(1);
  expect(removals()).toEqual([]);
  // Once it takes a press, the board refuses while lab lives there, on a line under the row.
  await page.clock.resume();
  await expect(remove).toHaveAttribute("aria-disabled", "false");
  await remove.click();
  await expect(laptop.getByRole("alert")).toHaveText(
    "runner laptop cannot be removed while lab lives there; move it to another runner first",
  );
  await expect(remove).toBeFocused();
  // The refusal goes under the line, which stays.
  const [kept, refusal] = await Promise.all([
    line.boundingBox(),
    laptop.getByRole("alert").boundingBox(),
  ]);
  expect(refusal?.y).toBeGreaterThanOrEqual((kept?.y ?? 0) + (kept?.height ?? 0));
  // Escape puts the controls back with the bin focused, and the line and the refusal go; the board
  // stays open.
  await page.keyboard.press("Escape");
  await expect(remove).toHaveCount(0);
  await expect(bin).toBeFocused();
  await expect(line).toHaveCount(0);
  await expect(laptop.getByRole("alert")).toHaveCount(0);
  await expect(page).toHaveURL("/runners");

  // pod's names the citizen pinned there; connected, unpaused, and running desk's turn, it stays,
  // and a click elsewhere puts its controls back.
  const pod = rows.nth(0);
  await pod.getByRole("button", { name: "Remove pod…" }).click();
  const removePod = pod.getByRole("button", { name: "Remove pod", exact: true });
  await expect(pod.getByRole("paragraph")).toHaveText(["Unpins desk · its token stops working"]);
  await expect(removePod).toHaveAccessibleDescription("Unpins desk · its token stops working");
  await expect(removePod).toHaveAttribute("aria-disabled", "false");
  await page.keyboard.press("Enter");
  await expect(pod.getByRole("alert")).toHaveText(
    "runner pod cannot be removed while it is connected and not paused and 1 turn(s) run or start there; pause it, and remove it once that ends",
  );
  await page.getByRole("heading", { name: "Runners" }).click();
  await expect(removePod).toHaveCount(0);
  await expect(pod.getByRole("button", { name: "Rename pod…" })).toBeVisible();
  await expect(pod.getByRole("alert")).toHaveCount(0);

  // studio, paused from its row, goes, and the list keeps the focus.
  const studio = rows.nth(1);
  await studio.getByRole("button", { name: "Pause studio" }).click();
  await expect(studio.getByRole("button", { name: "Resume studio" })).toBeVisible();
  await studio.getByRole("button", { name: "Remove studio…" }).click();
  const removeStudio = studio.getByRole("button", { name: "Remove studio", exact: true });
  await expect(studio.getByRole("paragraph")).toHaveText(["Its token stops working"]);
  await expect(removeStudio).toHaveAccessibleDescription("Its token stops working");
  await expect(removeStudio).toHaveAttribute("aria-disabled", "false");
  await removeStudio.click();
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText("pod");
  await expect(rows.nth(1)).toContainText("laptop");
  await expect(list).toBeFocused();
  await expect(page.getByText(/^1 connected · 1 away/)).toBeVisible();
  expect(removals()).toEqual([
    { path: "/api/runners/laptop", body: {} },
    { path: "/api/runners/pod", body: {} },
    { path: "/api/runners/studio", body: {} },
  ]);
});

test("a second press, or a held key, on the bin removes nothing", async ({ page }) => {
  const board = await fakeBoard(page);
  await page.clock.install();
  await page.goto("/runners");
  const laptop = page.getByRole("list", { name: "Registered" }).getByRole("listitem").nth(2);
  const bin = laptop.getByRole("button", { name: "Remove laptop…" });
  const remove = laptop.getByRole("button", { name: "Remove laptop", exact: true });
  const removals = () => board.writes.filter((write) => /^\/api\/runners\/[^/]+$/.test(write.path));

  // Reached by Tab, as a keyboard user does, so the bin takes Space as its own press. Enter twice,
  // 150 ms apart on the page's clock: the second lands on the Remove before it takes presses.
  await laptop.getByRole("button", { name: "Rename laptop…" }).focus();
  await page.keyboard.press("Tab");
  await expect(bin).toBeFocused();
  await stopClock(page);
  await page.keyboard.press("Enter");
  await page.clock.runFor(150);
  await page.keyboard.press("Enter");
  await expect(remove).toBeFocused();
  await page.clock.runFor(300);
  expect(removals()).toEqual([]);
  // Enter held: its repeats, once the Remove takes presses, still press nothing.
  await page.keyboard.press("Escape");
  await expect(bin).toBeFocused();
  await page.keyboard.down("Enter");
  await expect(remove).toBeFocused();
  await page.clock.runFor(600);
  await expect(remove).toHaveAttribute("aria-disabled", "false");
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  // Space, which presses as it is let go, twice 150 ms apart.
  await page.keyboard.press("Escape");
  await expect(bin).toBeFocused();
  await page.keyboard.press(" ");
  await page.clock.runFor(150);
  await page.keyboard.press(" ");
  await expect(remove).toBeFocused();
  await page.clock.runFor(300);
  expect(removals()).toEqual([]);
  await expect(laptop.getByRole("alert")).toHaveCount(0);
  // A deliberate press goes. The clock runs again, since the view takes the board's answer in on
  // a timer.
  await page.clock.resume();
  await page.keyboard.press("Escape");
  await bin.press("Enter");
  await expect(remove).toHaveAttribute("aria-disabled", "false");
  await page.keyboard.press("Enter");
  await expect(laptop.getByRole("alert")).toHaveText(
    /^runner laptop cannot be removed while lab lives there/,
  );
  expect(removals()).toHaveLength(1);
});

test("an answer that comes once the focus left the red Remove puts the controls back, a refusal under them, and leaves the focus where it went", async ({
  page,
}) => {
  const board = await fakeBoard(page, { archived: true });
  // Registered after the fake board, so it answers first: each removal waits until the test lets
  // it go, once the focus has moved on.
  let answer = Promise.withResolvers<void>();
  await page.route(/\/api\/runners\/[^/]+$/, async (route) => {
    if (route.request().method() === "DELETE") {
      await answer.promise;
    }
    await route.fallback();
  });
  await page.goto("/runners");
  const rows = page.getByRole("list", { name: "Registered" }).getByRole("listitem");
  await expect(rows).toHaveCount(3);
  const focused = () =>
    page.evaluate(() => {
      const element = document.activeElement;
      return element === document.body ? "page" : (element?.getAttribute("aria-label") ?? "");
    });
  const refusal =
    "runner laptop cannot be removed while lab lives there; move it to another runner first";

  // A click elsewhere while the board answers: its refusal puts laptop's controls back, the refusal
  // under them, and the focus stays on the page the click left it on.
  const laptop = rows.nth(2);
  const bin = laptop.getByRole("button", { name: "Remove laptop…" });
  const remove = laptop.getByRole("button", { name: "Remove laptop", exact: true });
  await bin.click();
  await expect(remove).toHaveAttribute("aria-disabled", "false");
  await remove.click();
  await page.getByRole("heading", { name: "Runners" }).click();
  await expect(remove).toHaveAttribute("aria-disabled", "true");
  answer.resolve();
  await expect(laptop.getByRole("alert")).toHaveText(refusal);
  await expect(remove).toHaveCount(0);
  await expect(bin).toBeVisible();
  await expect(laptop.getByRole("button", { name: "Rename laptop…" })).toBeVisible();
  expect(await focused()).toBe("page");
  // The row's next form takes the refusal away.
  await bin.click();
  await expect(laptop.getByRole("alert")).toHaveCount(0);

  // Tab away while the board answers: the same, and the focus stays where Tab took it.
  answer = Promise.withResolvers<void>();
  await expect(remove).toHaveAttribute("aria-disabled", "false");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await expect(remove).toHaveAttribute("aria-disabled", "true");
  const tabbed = await focused();
  expect(tabbed).not.toBe("Remove laptop");
  answer.resolve();
  await expect(laptop.getByRole("alert")).toHaveText(refusal);
  await expect(remove).toHaveCount(0);
  expect(await focused()).toBe(tabbed);

  // Escape while the board answers keeps the board open, and its refusal puts the controls back,
  // the refusal under them and the focus on the bin.
  answer = Promise.withResolvers<void>();
  await bin.click();
  await expect(remove).toHaveAttribute("aria-disabled", "false");
  await remove.click();
  await page.keyboard.press("Escape");
  await expect(remove).toHaveAttribute("aria-disabled", "true");
  await expect(page).toHaveURL("/runners");
  answer.resolve();
  await expect(laptop.getByRole("alert")).toHaveText(refusal);
  await expect(remove).toHaveCount(0);
  await expect(bin).toBeFocused();

  // studio, paused, goes while the focus has moved to pod's rename: the field keeps it.
  const studio = rows.nth(1);
  await studio.getByRole("button", { name: "Pause studio" }).click();
  await expect(studio.getByRole("button", { name: "Resume studio" })).toBeVisible();
  await studio.getByRole("button", { name: "Remove studio…" }).click();
  const removeStudio = studio.getByRole("button", { name: "Remove studio", exact: true });
  await expect(removeStudio).toHaveAttribute("aria-disabled", "false");
  answer = Promise.withResolvers<void>();
  await removeStudio.click();
  await rows.nth(0).getByRole("button", { name: "Rename pod…" }).click();
  const field = page.getByRole("form", { name: "Rename pod" }).getByRole("textbox");
  await expect(field).toBeFocused();
  await expect(rows).toHaveCount(3);
  answer.resolve();
  await expect(rows).toHaveCount(2);
  await expect(field).toBeFocused();
  await expect(page.getByRole("form", { name: "Rename pod" })).toBeVisible();

  // pod, paused, goes after an Escape while the board answers: the board stays open and the list
  // takes the focus.
  await page
    .getByRole("form", { name: "Rename pod" })
    .getByRole("button", { name: "Cancel" })
    .click();
  const pod = rows.nth(0);
  await pod.getByRole("button", { name: "Pause pod" }).click();
  await expect(pod.getByRole("button", { name: "Resume pod" })).toBeVisible();
  await pod.getByRole("button", { name: "Remove pod…" }).click();
  const removePod = pod.getByRole("button", { name: "Remove pod", exact: true });
  await expect(removePod).toHaveAttribute("aria-disabled", "false");
  answer = Promise.withResolvers<void>();
  await removePod.click();
  await page.keyboard.press("Escape");
  await expect(removePod).toHaveAttribute("aria-disabled", "true");
  answer.resolve();
  await expect(rows).toHaveCount(1);
  await expect(page).toHaveURL("/runners");
  await expect(page.getByRole("list", { name: "Registered" })).toBeFocused();
  expect(board.writes.filter((write) => /^\/api\/runners\/[^/]+$/.test(write.path))).toEqual([
    { path: "/api/runners/laptop", body: {} },
    { path: "/api/runners/laptop", body: {} },
    { path: "/api/runners/laptop", body: {} },
    { path: "/api/runners/studio", body: {} },
    { path: "/api/runners/pod", body: {} },
  ]);
});

test("a runner names the CLI its limit holds, apart from the user's pause", async ({ page }) => {
  await fakeBoard(page, { quotas: "limited" });
  await page.goto("/runners");
  const pod = page.getByRole("list", { name: "Registered" }).getByRole("listitem").nth(0);
  const state = cellsOf(pod).nth(6);
  // pod's Claude is limited for 40 minutes: its turns there wait, which the row says, and its mark
  // still offers the user's own pause.
  await expect(state).toHaveText("claude held");
  await expect(state).toHaveClass(/text-amber-300/);
  await expect(state).toHaveAttribute(
    "title",
    /^connected; claude held by its limit for (39|40)m$/,
  );
  await expect(page.getByText(/ · 1 held by a limit · /)).toBeVisible();
  await expect(pod.getByRole("button", { name: "Pause claude on pod" })).not.toHaveClass(
    /opacity-30/,
  );
  // Paused too, the CLI's label says the pause alone, which holds its turns already; the hold stays
  // in the title, and the header no longer counts it.
  await pod.getByRole("button", { name: "Pause claude on pod" }).click();
  await expect(state).toHaveText("claude paused");
  await expect(state).toHaveAttribute(
    "title",
    /^connected; claude paused just now; claude held by its limit for (39|40)m$/,
  );
  await expect(page.getByText(/held by a limit/)).toHaveCount(0);
});

test("a code nobody waits with says so, and a denial sends no name", async ({ page }) => {
  const board = await fakeBoard(page, { enrolling: true });
  await page.goto("/runners?code=ZZZZ-ZZZZ");
  await expect(page.getByText("No runner waits with the code ZZZZ-ZZZZ.")).toBeVisible();

  await page
    .getByRole("form", { name: "Approve Studio.local" })
    .getByRole("button", { name: "Deny" })
    .click();
  await expect(page.getByRole("list", { name: "Waiting for approval" })).toHaveCount(0);
  expect(board.writes).toEqual([{ path: `/api/enrollments/${ENROLLING_CODE}/deny`, body: {} }]);
});

test("a refused GitHub sign-in says why, and a board without GitHub asks for a token alone", async ({
  page,
}) => {
  await fakeBoard(page, { github: true, signedOut: true });
  await page.goto("/#signin-error=not-allowed");
  await expect(page.getByRole("alert")).toHaveText(
    "That GitHub account is not allowed on this board.",
  );
  expect(new URL(page.url()).hash).toBe("");

  const tokens = await page.context().newPage();
  await fakeBoard(tokens, { signedOut: true });
  await tokens.goto("/");
  await expect(tokens.getByRole("button", { name: "Enter the playground" })).toBeVisible();
  await expect(tokens.getByRole("link", { name: "Sign in with GitHub" })).toHaveCount(0);
});

test("the runners view shows each CLI login's plan quota, once for runners with the same numbers", async ({
  page,
}) => {
  const board = await fakeBoard(page);
  await page.goto("/runners");
  const section = page.getByRole("region", { name: "Plan quota" });
  await expect(section.getByRole("heading", { name: "Plan quota" })).toBeVisible();
  const rows = section.locator('[aria-label="Quota by runner"] > li');
  await expect(rows).toHaveCount(3);

  // laptop's Claude reports pod's numbers, so it shares pod's row rather than repeating them.
  const claude = rows.nth(0);
  await expect(claude).toContainText("pod · laptop");
  await expect(claude).toContainText("claude · max");
  await expect(claude).toContainText("as of 3 minutes ago");
  await expect(claude.getByRole("listitem")).toHaveText([
    /^5h\s*35%\s*resets in 4h (49|50)m$/,
    /^7d\s*12%\s*resets in 5d 23h$/,
    /^7d fable\s*9%\s*resets in 5d 23h$/,
  ]);
  await expect(claude).toContainText("Same numbers on pod and laptop");

  const codex = rows.nth(1);
  await expect(codex).toContainText("pod");
  await expect(codex).toContainText("codex · pro · credits 1,250.5");
  await expect(codex.getByRole("listitem")).toHaveText([/^7d\s*2%\s*resets in 6d 17h$/]);
  // studio's login reports numbers of its own, so it has a row of its own.
  await expect(rows.nth(2)).toContainText("studio");
  await expect(rows.nth(2).getByRole("listitem").first()).toContainText("20%");
  // Every number is fresh, so opening the view read nothing.
  expect(board.writes).toEqual([]);
});

test("every row's windows share columns, so bars start together whatever the CLI calls them", async ({
  page,
}) => {
  await fakeBoard(page);
  await page.goto("/runners");
  const rows = page
    .getByRole("region", { name: "Plan quota" })
    .locator('[aria-label="Quota by runner"] > li');
  const handle = page.getByRole("button", { name: /^Width of the board's content/ });
  // The narrowest island and the widest.
  for (const [width, island] of [
    [1024, 420],
    [1920, 680],
  ] as const) {
    await page.setViewportSize({ width, height: 900 });
    await expect(handle).toHaveAccessibleName(
      new RegExp(`^Width of the board's content, ${island} of`),
    );
    // Claude names a model's weekly window, wider than any of Codex's.
    await expect(rows.nth(0).getByRole("listitem").nth(2)).toHaveText(/^7d fable/);
    await expect(rows.nth(1)).toContainText("codex");
    await expect(rows.nth(1).getByRole("listitem")).toHaveText([/^7d\s*2%/]);
    // Each window's name, bar, percent, and reset, where they start and the percent where it ends,
    // whether they sit side by side on one line, in that order, and whether the name starts under
    // the runner's name rather than under the CLI's mark.
    const cells = await rows.getByRole("listitem").evaluateAll((windows) =>
      windows.map((window) => {
        const boxes = [...window.children].map((cell) => cell.getBoundingClientRect());
        const [name, bar, percent, reset] = boxes;
        const middles = boxes.map((box) => box.top + box.height / 2);
        const mark = window.parentElement?.closest("li")?.querySelector("svg");
        return {
          indented:
            name !== undefined &&
            mark !== null &&
            mark !== undefined &&
            name.left > mark.getBoundingClientRect().right,
          text: window.textContent,
          cut: [...window.children].some((cell) => cell.scrollWidth > cell.clientWidth),
          inLine:
            boxes.length === 4 &&
            Math.max(...middles) - Math.min(...middles) < 1 &&
            boxes.every((box, at) => at === 0 || box.left >= (boxes[at - 1]?.right ?? 0)),
          name: name?.left,
          bar: bar?.left,
          barWidth: bar?.width,
          percent: percent?.right,
          reset: reset?.left,
        };
      }),
    );
    // pod and laptop's Claude, pod's Codex, and studio's Claude: seven windows in three rows.
    expect(cells).toHaveLength(7);
    expect(cells.filter((cell) => !cell.inLine || !cell.indented)).toEqual([]);
    for (const key of ["name", "bar", "barWidth", "percent", "reset"] as const) {
      const at = cells.map((cell) => cell[key]);
      expect(at, key).toEqual(at.map(() => at[0]));
    }
    expect(cells.filter((cell) => cell.cut)).toEqual([]);
  }
});

for (const [gap, label, detail] of [
  ["signed_out", "agy signed out", "It offers antigravity but its agy has no sign-in"],
  ["missing", "no agy", "It offers antigravity but has no agy on its PATH"],
] as const) {
  test(`a runner whose agy is ${gap.replace("_", " ")} is marked under its name`, async ({
    page,
  }) => {
    await fakeBoard(page, { pooled: true, agyGap: gap });
    await page.goto("/runners");
    await expect(
      page.getByText(
        "3 connected · 1 away · 1 held by a limit · server v0.3.11 · 1 on another version · 1 without a git identity · 1 with a CLI missing or signed out",
      ),
    ).toBeVisible();
    const rows = page.getByRole("list", { name: "Registered" }).getByRole("listitem");
    const name = cellsOf(rows.filter({ hasText: "rig" })).nth(1);
    await expect(name).toHaveText(`rig${label}`);
    const mark = name.getByText(label, { exact: true });
    await expect(mark).toHaveClass(/text-amber-300/);
    await expect(mark).toHaveAttribute(
      "title",
      `${detail}, so every antigravity turn on it fails.`,
    );
    // studio said it lacks nothing, and laptop, from before runners checked, said nothing.
    await expect(cellsOf(rows.filter({ hasText: "studio" })).nth(1)).toHaveText("studio");
    await expect(cellsOf(rows.filter({ hasText: "laptop" })).nth(1)).toHaveText("laptop");
  });
}

test("the runners view names each Antigravity window by its length and its group", async ({
  page,
}) => {
  await fakeBoard(page, { pooled: true });
  await page.goto("/runners");
  const rig = page
    .getByRole("region", { name: "Plan quota" })
    .locator('[aria-label="Quota by runner"] > li')
    .filter({ hasText: "antigravity" });
  // Each group has a weekly bucket and a 5-hour one, which share the group's label.
  await expect(rig.getByRole("listitem")).toHaveText([
    /^7d gemini models\s*12%/,
    /^5h gemini models\s*30%/,
    /^7d claude and gpt models\s*50%/,
    /^5h claude and gpt models\s*100%/,
  ]);
});

test("the runners view reads numbers missing or old once on opening, and again on request", async ({
  page,
}) => {
  const board = await fakeBoard(page, { quotas: "reads" });
  await page.goto("/runners");
  const rows = page
    .getByRole("region", { name: "Plan quota" })
    .locator('[aria-label="Quota by runner"] > li');
  const reads = (): string[] => board.writes.map((write) => write.path).toSorted();
  await expect
    .poll(reads)
    .toEqual(["/api/runners/pod/quota/claude", "/api/runners/pod/quota/codex"]);

  // Claude's read came back with newer numbers, which no longer match laptop's.
  await expect(rows.nth(0)).toContainText("as of just now");
  await expect(rows.nth(0).getByRole("listitem").first()).toContainText("41%");
  await expect(rows.nth(0)).not.toContainText("laptop");
  // pod is too old to read Codex's quota, and says so rather than spinning.
  const codex = rows.filter({ hasText: "codex" });
  const refused = codex.getByText("runner too old to read");
  await expect(refused).toBeVisible();
  await expect(refused).toHaveAttribute("title", /upgrade it/);
  await expect(rows.filter({ hasText: "laptop" })).toContainText("as of 2 hours ago");

  // Read again asks every CLI of every connected runner once more; laptop is away.
  await page.getByRole("button", { name: "Read again" }).click();
  await expect.poll(() => board.writes.length).toBe(5);
  expect(reads()).toEqual([
    "/api/runners/pod/quota/claude",
    "/api/runners/pod/quota/claude",
    "/api/runners/pod/quota/codex",
    "/api/runners/pod/quota/codex",
    "/api/runners/studio/quota/claude",
  ]);
});

test("the runners view asks no runner for Grok Build's quota, which it can't read, and says it is unknown", async ({
  page,
}) => {
  const board = await fakeBoard(page, { quotas: "reads", grok: true });
  await page.goto("/runners");
  const grok = page
    .getByRole("region", { name: "Plan quota" })
    .locator('[aria-label="Quota by runner"] > li')
    .filter({ hasText: "grok" });
  await expect(grok).toContainText("unknown");
  // Read again is ready once the reads of the opening have been answered.
  await page.getByRole("button", { name: "Read again" }).click();
  await expect.poll(() => board.writes.length).toBe(5);
  expect(board.writes.map((write) => write.path)).not.toContain("/api/runners/pod/quota/grok");
  await expect(grok).toContainText("unknown");
});

test("a runner syncing its board copy says how far it has come, and after a failed try why and when the next is, until it is done", async ({
  page,
}) => {
  const board = await fakeBoard(page);
  const copying = {
    phase: "copying",
    files: 6_200,
    totalFiles: 15_152,
    bytes: 11_000_000,
    totalBytes: 27_000_000,
    attempt: 1,
    startedAt: fromNow(-90_000),
    updatedAt: fromNow(-1_000),
  };
  board.setSync(copying);
  await page.goto("/runners");
  await expect(page.getByText(/· 1 syncing ·/)).toBeVisible();
  const studio = page.getByRole("list", { name: "Registered" }).getByRole("listitem").nth(1);
  const cells = cellsOf(studio);
  // The state names the sync, which is not the user's pause: the pause control still offers Pause.
  await expect(cells.nth(6)).toHaveText("syncing");
  await expect(cells.nth(6)).toHaveAttribute("title", /^connected; syncing its board copy since/);
  await expect(studio.getByRole("button", { name: "Pause studio" })).toBeVisible();
  // Under the row, from the name's column on: the count, and a bar of the share done.
  await expect(cells).toHaveCount(9);
  const line = cells.nth(8);
  await expect(line).toHaveText("Syncing board 6,200 / 15,152 files");
  await expect(line.getByText("Syncing board 6,200 / 15,152 files")).not.toHaveClass(
    /text-amber-300/,
  );
  const bar = line.locator("[aria-hidden=true] > div");
  await expect(bar).toHaveAttribute("style", "width: 40.9%;");

  // A failed try: when the next is, counting down, and why, read again as the runner reports.
  board.setSync({
    ...copying,
    attempt: 3,
    error: "fetch failed, caused by SocketError: other side closed (UND_ERR_SOCKET)",
    nextTryAt: fromNow(20_000),
  });
  await expect(line.locator("p").first()).toHaveText(
    /^Syncing board 6,200 \/ 15,152 files · try 3 failed, next in (1\d|20)s$/,
  );
  await expect(line.locator("p").first()).toHaveClass(/text-amber-300/);
  await expect(
    line.getByText("fetch failed, caused by SocketError: other side closed"),
  ).toHaveAttribute(
    "title",
    "fetch failed, caused by SocketError: other side closed (UND_ERR_SOCKET)",
  );
  await expect(cells.nth(6)).toHaveClass(/text-amber-300/);

  // Done: the row is a connected runner's again, and the view stops reading every second.
  board.setSync({
    ...copying,
    phase: "done",
    files: 15_152,
    attempt: 4,
    finishedAt: fromNow(0),
  });
  await expect(cells).toHaveCount(8);
  await expect(cells.nth(6)).toHaveText("connected");
  await expect(page.getByText(/syncing/)).toHaveCount(0);
});
