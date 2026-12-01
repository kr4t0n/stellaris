import { expect, test, type Page } from "@playwright/test";
import { type FakeBoard, fakeBoard, png, POSTED_IMAGES, STAGE_TASK } from "./board.js";

/** The board's content island, where a task's view opens. */
function viewOf(page: Page) {
  return page.getByRole("region", { name: "Board content" });
}

/** A key as the composer makes one: 16 random bytes in hex. */
const KEY = /^[0-9a-f]{32}$/;

test("a sent message shows from the post's answer, while the thread's read is still held, and the composer reads nothing of its own", async ({
  page,
}) => {
  await fakeBoard(page);
  // Every read of the thread after the first is held until the end, and counted.
  let holding = false;
  let reads = 0;
  const held = Promise.withResolvers<void>();
  await page.route(`**/api/threads/${STAGE_TASK}`, async (route) => {
    if (holding) {
      reads += 1;
      await held.promise;
    }
    await route.fallback();
  });
  await page.goto(`/task/${STAGE_TASK}`);
  const view = viewOf(page);
  const thread = view.getByRole("region", { name: "Thread" });
  await expect(thread).toContainText("Survey done: twelve methods in SURVEY.md, with sources.");

  holding = true;
  const box = view.getByRole("textbox", { name: "Write in the task's thread" });
  await box.fill("Shown from the answer.");
  await box.press("Enter");
  await expect(thread).toContainText("Shown from the answer.");
  await expect(box).toHaveValue("");
  // The board's event for the post reads the thread again; the composer adds no read of its own.
  expect(reads).toBe(0);
  held.resolve();
});

test("a channel's post shows from its answer too", async ({ page }) => {
  await fakeBoard(page);
  const held = Promise.withResolvers<void>();
  let holding = false;
  await page.route("**/api/channels/lab/general", async (route) => {
    if (holding) {
      await held.promise;
    }
    await route.fallback();
  });
  await page.goto("/c/lab/general");
  const view = viewOf(page);
  const box = view.getByRole("textbox", { name: "Message #general" });
  await expect(box).toBeVisible();
  holding = true;
  await box.fill("In the channel at once.");
  await box.press("Enter");
  await expect(view.getByText("In the channel at once.", { exact: true })).toBeVisible();
  held.resolve();
});

test("a post whose answer was lost goes again with the same key and is stored once; changed text goes with a new key", async ({
  page,
}) => {
  const board = await fakeBoard(page);
  await page.goto(`/task/${STAGE_TASK}`);
  const view = viewOf(page);
  const thread = view.getByRole("region", { name: "Thread" });
  const box = view.getByRole("textbox", { name: "Write in the task's thread" });
  await expect(thread).toContainText("Survey done");

  // The board stores the post, but its answer never arrives: the box keeps the text and says so.
  board.loseNextPostAnswer();
  await box.fill("Stored once.");
  await box.press("Enter");
  await expect(view.getByRole("alert")).toHaveText("The board server is not reachable.");
  await expect(box).toHaveValue("Stored once.");

  // Sent again, it carries the same key, and the board answers with the post it stored.
  await box.press("Enter");
  await expect(box).toHaveValue("");
  await expect(thread.getByText("Stored once.", { exact: true })).toHaveCount(1);
  expect(board.stored("Stored once.")).toBe(1);
  const posts = board.writes
    .filter((write) => write.path === "/api/verbs/post_message")
    .map((write) => write.body["idempotency_key"]);
  expect(posts).toHaveLength(2);
  expect(posts[0]).toMatch(KEY);
  expect(posts[1]).toBe(posts[0]);

  // A lost answer, then the text changed: a new post, with a new key.
  board.loseNextPostAnswer();
  await box.fill("A second post.");
  await box.press("Enter");
  await expect(view.getByRole("alert")).toHaveText("The board server is not reachable.");
  await box.fill("A second post, changed.");
  await box.press("Enter");
  await expect(box).toHaveValue("");
  const keys = board.writes
    .filter((write) => write.path === "/api/verbs/post_message")
    .map((write) => write.body["idempotency_key"]);
  expect(keys).toHaveLength(4);
  expect(keys[3]).not.toBe(keys[2]);
  expect(new Set(keys).size).toBe(3);
});

test("a post a gateway answered with a 502 after the board stored it goes again with its key, stored once", async ({
  page,
}) => {
  const board = await fakeBoard(page);
  await page.goto(`/task/${STAGE_TASK}`);
  const view = viewOf(page);
  const thread = view.getByRole("region", { name: "Thread" });
  const box = view.getByRole("textbox", { name: "Write in the task's thread" });
  await expect(thread).toContainText("Survey done");

  board.loseNextPostAnswer("502");
  await box.fill("Past the gateway once.");
  await box.press("Enter");
  await expect(view.getByRole("alert")).toHaveText("/api/verbs/post_message answered 502");
  await expect(box).toHaveValue("Past the gateway once.");
  await box.press("Enter");
  await expect(box).toHaveValue("");
  await expect(thread.getByText("Past the gateway once.", { exact: true })).toHaveCount(1);
  expect(board.stored("Past the gateway once.")).toBe(1);
});

test("an ask whose post's answer was lost goes again into the thread it opened, stored once", async ({
  page,
}) => {
  const board = await fakeBoard(page, { asks: true });
  await page.goto("/");
  // The hint shows once the page is up, and Space then opens the ask box.
  await expect(page.getByRole("button", { name: /to ask$/ })).toBeVisible();
  await page.keyboard.press("Space");
  const ask = page.getByRole("region", { name: "Ask", exact: true });
  const field = ask.getByRole("textbox", { name: "Ask the front desk" });
  await expect(field).toBeFocused();

  board.loseNextPostAnswer();
  await field.fill("Who owns the nightly?");
  await field.press("Enter");
  await expect(ask.getByRole("alert")).toHaveText("The board server is not reachable.");
  await field.press("Enter");
  await expect(field).toHaveValue("");

  const opened = board.writes.filter((write) => write.path === "/api/verbs/open_thread");
  const posts = board.writes.filter((write) => write.path === "/api/verbs/post_message");
  expect(opened).toHaveLength(1);
  expect(posts).toHaveLength(2);
  expect(posts[1]?.body).toEqual(posts[0]?.body);
  expect(board.stored("Who owns the nightly?")).toBe(1);
});

for (const loss of ["reset", "502"] as const) {
  test(`an ask whose thread's open lost its answer to a ${loss} opens one thread, with one post`, async ({
    page,
  }) => {
    const board = await fakeBoard(page, { asks: true });
    await page.goto("/");
    await expect(page.getByRole("button", { name: /to ask$/ })).toBeVisible();
    await page.keyboard.press("Space");
    const ask = page.getByRole("region", { name: "Ask", exact: true });
    const field = ask.getByRole("textbox", { name: "Ask the front desk" });
    await expect(field).toBeFocused();

    // The board opens the thread, but its answer never arrives, so nothing is posted yet.
    board.loseNextOpenAnswer(loss);
    await field.fill("Who runs the nightly?");
    await field.press("Enter");
    await expect(ask.getByRole("alert")).toHaveText(
      loss === "502" ? "/api/verbs/open_thread answered 502" : "The board server is not reachable.",
    );
    await expect(field).toHaveValue("Who runs the nightly?");
    // Sent again, the open carries the same key, and the board answers with the thread it opened.
    await field.press("Enter");
    await expect(field).toHaveValue("");

    const opens = board.writes.filter((write) => write.path === "/api/verbs/open_thread");
    expect(opens).toHaveLength(2);
    expect(board.opened(String(opens[0]?.body["title"]))).toBe(1);
    expect(board.stored("Who runs the nightly?")).toBe(1);
    expect(opens[0]?.body["idempotency_key"]).toMatch(KEY);
    expect(opens[1]?.body).toEqual(opens[0]?.body);
  });

  test(`a new thread whose open lost its answer to a ${loss} is opened once, with one first message`, async ({
    page,
  }) => {
    const board = await fakeBoard(page);
    await page.goto("/c/lab/general");
    const view = viewOf(page);
    await view.getByRole("button", { name: "New thread" }).click();
    await view.getByRole("textbox", { name: "Thread title" }).fill("Rollout order");
    await view.getByRole("textbox", { name: "First message" }).fill("Docs first.");

    board.loseNextOpenAnswer(loss);
    await view.getByRole("button", { name: "Open thread" }).click();
    await expect(view.getByRole("alert")).toHaveText(
      loss === "502" ? "/api/verbs/open_thread answered 502" : "The board server is not reachable.",
    );
    await view.getByRole("button", { name: "Open thread" }).click();
    await expect(page).toHaveURL(/\/thread\//);

    const opens = board.writes.filter((write) => write.path === "/api/verbs/open_thread");
    const posts = board.writes.filter((write) => write.path === "/api/verbs/post_message");
    expect(opens).toHaveLength(2);
    expect(posts).toHaveLength(1);
    expect(board.opened("Rollout order")).toBe(1);
    expect(board.stored("Docs first.")).toBe(1);
    expect(opens[0]?.body["idempotency_key"]).toMatch(KEY);
    expect(opens[1]?.body).toEqual(opens[0]?.body);
    expect(posts[0]?.body["idempotency_key"]).toMatch(KEY);
  });
}

test("a new thread whose first message lost its answer goes again into the same thread, stored once", async ({
  page,
}) => {
  const board = await fakeBoard(page);
  await page.goto("/c/lab/general");
  const view = viewOf(page);
  await view.getByRole("button", { name: "New thread" }).click();
  await view.getByRole("textbox", { name: "Thread title" }).fill("Rollout order");
  await view.getByRole("textbox", { name: "First message" }).fill("Docs first.");

  board.loseNextPostAnswer();
  await view.getByRole("button", { name: "Open thread" }).click();
  await expect(view.getByRole("alert")).toHaveText("The board server is not reachable.");
  await view.getByRole("button", { name: "Open thread" }).click();
  await expect(page).toHaveURL(/\/thread\//);

  const opens = board.writes.filter((write) => write.path === "/api/verbs/open_thread");
  const posts = board.writes.filter((write) => write.path === "/api/verbs/post_message");
  expect(opens).toHaveLength(2);
  expect(posts).toHaveLength(2);
  expect(board.opened("Rollout order")).toBe(1);
  expect(board.stored("Docs first.")).toBe(1);
  expect(opens[1]?.body).toEqual(opens[0]?.body);
  expect(posts[1]?.body).toEqual(posts[0]?.body);
});

test("a new thread's changed title goes with a new key, and its changed first message too", async ({
  page,
}) => {
  const board = await fakeBoard(page);
  await page.goto("/c/lab/general");
  const view = viewOf(page);
  await view.getByRole("button", { name: "New thread" }).click();
  const title = view.getByRole("textbox", { name: "Thread title" });
  const first = view.getByRole("textbox", { name: "First message" });
  await title.fill("Rollout order");
  await first.fill("Docs first.");

  // The open's answer is lost, then the title changes: a new open, with a new key.
  board.loseNextOpenAnswer();
  await view.getByRole("button", { name: "Open thread" }).click();
  await expect(view.getByRole("alert")).toHaveText("The board server is not reachable.");
  await title.fill("Rollout order, revised");
  // The next first message's answer is lost, then the message changes: a new post, new key.
  board.loseNextPostAnswer();
  await view.getByRole("button", { name: "Open thread" }).click();
  await expect(view.getByRole("alert")).toHaveText("The board server is not reachable.");
  await first.fill("Docs first, then the export view.");
  await view.getByRole("button", { name: "Open thread" }).click();
  await expect(page).toHaveURL(/\/thread\//);

  const opens = board.writes
    .filter((write) => write.path === "/api/verbs/open_thread")
    .map((write) => write.body["idempotency_key"]);
  const posts = board.writes
    .filter((write) => write.path === "/api/verbs/post_message")
    .map((write) => write.body["idempotency_key"]);
  expect(opens).toHaveLength(3);
  expect(opens[1]).not.toBe(opens[0]);
  expect(opens[2]).toBe(opens[1]);
  expect(posts).toHaveLength(2);
  expect(posts[1]).not.toBe(posts[0]);
  expect(board.opened("Rollout order, revised")).toBe(1);
  expect(board.stored("Docs first, then the export view.")).toBe(1);
});

/** Holds each post's answer until the test lets it go. */
async function holdPosts(page: Page): Promise<PromiseWithResolvers<void>> {
  const held = Promise.withResolvers<void>();
  await page.route("**/api/verbs/post_message", async (route) => {
    await held.promise;
    await route.fallback();
  });
  return held;
}

/** The bodies of the posts the fake board took, in order. */
function postsTo(board: FakeBoard): unknown[] {
  return board.writes
    .filter((write) => write.path === "/api/verbs/post_message")
    .map((write) => write.body["body"]);
}

test("once a post is answered, what went leaves the box and only what was typed after it stays", async ({
  page,
}) => {
  await fakeBoard(page);
  await page.goto(`/task/${STAGE_TASK}`);
  const view = viewOf(page);
  const thread = view.getByRole("region", { name: "Thread" });
  const box = view.getByRole("textbox", { name: "Write in the task's thread" });
  const send = view.getByRole("button", { name: "Send" });
  await expect(thread).toContainText("Survey done");

  const held = await holdPosts(page);
  await box.fill("First thought.");
  await box.press("Enter");
  await expect(send).toHaveAttribute("aria-busy", "true");
  await box.press("End");
  await box.pressSequentially(" And a second.");
  held.resolve();
  await expect(thread).toContainText("First thought.");
  await expect(send).toHaveAttribute("aria-busy", "false");
  await expect(box).toHaveValue("And a second.");
  // The caret stays after what was typed, so the next key goes on from there.
  await box.pressSequentially(" Third.");
  await expect(box).toHaveValue("And a second. Third.");
});

test("once an approval lands, its note leaves the box and only what was typed after it stays", async ({
  page,
}) => {
  const board = await fakeBoard(page);
  await page.goto(`/task/${STAGE_TASK}`);
  const view = viewOf(page);
  const box = view.getByRole("textbox", { name: "Write in the task's thread" });
  const approve = view.getByRole("button", { name: "Approve", exact: true });
  await expect(approve).toBeEnabled();

  const held = Promise.withResolvers<void>();
  await page.route("**/api/verbs/advance_task", async (route) => {
    await held.promise;
    await route.fallback();
  });
  await box.fill("LGTM.");
  await approve.click();
  await expect(approve).toHaveAttribute("aria-busy", "true");
  await box.press("End");
  await box.pressSequentially(" One more thing.");
  held.resolve();
  await expect(approve).toHaveCount(0);
  expect(board.writes.at(-1)).toEqual({
    path: "/api/verbs/advance_task",
    body: { task_id: STAGE_TASK, note: "LGTM." },
  });
  await expect(box).toHaveValue("One more thing.");
});

test("a mention picked while a post is on its way stays once the post leaves the box", async ({
  page,
}) => {
  const board = await fakeBoard(page);
  await page.goto(`/task/${STAGE_TASK}`);
  const view = viewOf(page);
  const thread = view.getByRole("region", { name: "Thread" });
  const box = view.getByRole("textbox", { name: "Write in the task's thread" });
  const send = view.getByRole("button", { name: "Send" });
  await expect(thread).toContainText("Survey done");

  const held = await holdPosts(page);
  await box.fill("First thought.");
  await box.press("Enter");
  await expect(send).toHaveAttribute("aria-busy", "true");
  await box.press("End");
  await box.pressSequentially(" @de");
  await expect(view.getByRole("list", { name: "Citizens to mention" })).toBeVisible();
  // Enter picks the mention while the list is open, and sends nothing.
  await box.press("Enter");
  await expect(box).toHaveValue("First thought. @desk ");
  held.resolve();
  await expect(thread).toContainText("First thought.");
  await expect(box).toHaveValue("@desk ");
  expect(postsTo(board)).toEqual(["First thought."]);
});

test("an image added while a post is on its way stays once the post leaves, and its upload still settles", async ({
  page,
}) => {
  await fakeBoard(page);
  await page.goto(`/task/${STAGE_TASK}`);
  const view = viewOf(page);
  const thread = view.getByRole("region", { name: "Thread" });
  const box = view.getByRole("textbox", { name: "Write in the task's thread" });
  const send = view.getByRole("button", { name: "Send" });
  await expect(thread).toContainText("Survey done");

  const held = await holdPosts(page);
  const upload = Promise.withResolvers<void>();
  await page.route(
    (url) => url.pathname === "/api/images",
    async (route) => {
      await upload.promise;
      await route.fallback();
    },
  );
  await box.fill("First thought.");
  await box.press("Enter");
  await expect(send).toHaveAttribute("aria-busy", "true");
  await box.press("End");
  const chooser = page.waitForEvent("filechooser");
  await view.getByRole("button", { name: "Add images" }).click();
  await (
    await chooser
  ).setFiles({ name: "wide.png", mimeType: "image/png", buffer: png(400, 100) });
  await expect(box).toHaveValue("First thought.![Uploading wide.png…]()");
  held.resolve();
  await expect(thread).toContainText("First thought.");
  await expect(box).toHaveValue("![Uploading wide.png…]()");
  upload.resolve();
  await expect(box).toHaveValue(`![wide.png](image:${POSTED_IMAGES[0]})`);
});

test("a mention whose list is open when a post's answer lands is picked where the caret is", async ({
  page,
}) => {
  const board = await fakeBoard(page);
  await page.goto(`/task/${STAGE_TASK}`);
  const view = viewOf(page);
  const thread = view.getByRole("region", { name: "Thread" });
  const box = view.getByRole("textbox", { name: "Write in the task's thread" });
  const send = view.getByRole("button", { name: "Send" });
  const list = view.getByRole("list", { name: "Citizens to mention" });
  await expect(thread).toContainText("Survey done");

  const held = await holdPosts(page);
  await box.fill("First thought.");
  await box.press("Enter");
  await expect(send).toHaveAttribute("aria-busy", "true");
  await box.press("End");
  await box.pressSequentially(" @de");
  await expect(list).toBeVisible();
  held.resolve();
  await expect(thread).toContainText("First thought.");
  await expect(box).toHaveValue("@de");
  await expect(list).toBeVisible();
  await box.press("Enter");
  await expect(box).toHaveValue("@desk ");
  await box.pressSequentially("look");
  await expect(box).toHaveValue("@desk look");
  expect(postsTo(board)).toEqual(["First thought."]);
});

test("a mention typed while an image uploads is picked once the upload settles", async ({
  page,
}) => {
  const board = await fakeBoard(page);
  await page.goto(`/task/${STAGE_TASK}`);
  const view = viewOf(page);
  const thread = view.getByRole("region", { name: "Thread" });
  const box = view.getByRole("textbox", { name: "Write in the task's thread" });
  const list = view.getByRole("list", { name: "Citizens to mention" });
  await expect(thread).toContainText("Survey done");

  const upload = Promise.withResolvers<void>();
  await page.route(
    (url) => url.pathname === "/api/images",
    async (route) => {
      await upload.promise;
      await route.fallback();
    },
  );
  await box.fill("Look ");
  await box.press("End");
  const chooser = page.waitForEvent("filechooser");
  await view.getByRole("button", { name: "Add images" }).click();
  await (
    await chooser
  ).setFiles({ name: "wide.png", mimeType: "image/png", buffer: png(400, 100) });
  await expect(box).toHaveValue("Look ![Uploading wide.png…]()");
  await box.pressSequentially(" @de");
  await expect(list).toBeVisible();
  upload.resolve();
  const image = `![wide.png](image:${POSTED_IMAGES[0]})`;
  await expect(box).toHaveValue(`Look ${image} @de`);
  await expect(list).toBeVisible();
  await box.press("Enter");
  await expect(box).toHaveValue(`Look ${image} @desk `);
  // Enter picked the name and sent nothing: the one post is the one Send makes now.
  await box.pressSequentially("look");
  await box.press("Enter");
  await expect(box).toHaveValue("");
  expect(postsTo(board)).toEqual([`Look ${image} @desk look`]);
});

test("a post changed while it went stays in the box as it was left", async ({ page }) => {
  const board = await fakeBoard(page);
  await page.goto(`/task/${STAGE_TASK}`);
  const view = viewOf(page);
  const thread = view.getByRole("region", { name: "Thread" });
  const box = view.getByRole("textbox", { name: "Write in the task's thread" });
  const send = view.getByRole("button", { name: "Send" });
  await expect(thread).toContainText("Survey done");

  const held = await holdPosts(page);
  await box.fill("Ship teh");
  await box.press("Enter");
  await expect(send).toHaveAttribute("aria-busy", "true");
  // Its last word replaced in one edit, as a spelling correction makes it.
  await box.press("End");
  await box.press("Shift+Control+ArrowLeft");
  await page.keyboard.insertText("the");
  held.resolve();
  await expect(thread).toContainText("Ship teh");
  await expect(send).toHaveAttribute("aria-busy", "false");
  await expect(box).toHaveValue("Ship the");
  expect(postsTo(board)).toEqual(["Ship teh"]);
});

// MDN's keydown page: compositionend may fire before the keydown of the key that ends it, which then
// reads isComposing false and keyCode 229. Both orders of that keydown and the commit are played.
for (const order of ["committed before", "committed after"] as const) {
  test(`Return that ends an input method's composition sends nothing, ${order} its keydown`, async ({
    page,
  }) => {
    const board = await fakeBoard(page);
    await page.goto(`/task/${STAGE_TASK}`);
    const view = viewOf(page);
    const thread = view.getByRole("region", { name: "Thread" });
    const box = view.getByRole("textbox", { name: "Write in the task's thread" });
    await expect(thread).toContainText("Survey done");

    const cdp = await page.context().newCDPSession(page);
    await box.fill("Hello ");
    await box.press("End");
    await cdp.send("Input.imeSetComposition", { text: "wor", selectionStart: 3, selectionEnd: 3 });
    const commit = () => cdp.send("Input.insertText", { text: "world" });
    if (order === "committed before") {
      await commit();
    }
    await box.dispatchEvent("keydown", {
      key: "Enter",
      code: "Enter",
      keyCode: 229,
      isComposing: false,
      bubbles: true,
      cancelable: true,
    });
    if (order === "committed after") {
      await commit();
    }
    await expect(box).toHaveValue("Hello world");
    await box.pressSequentially(" again");
    await box.press("Enter");
    await expect(thread).toContainText("Hello world again");
    await expect(box).toHaveValue("");
    expect(postsTo(board)).toEqual(["Hello world again"]);
  });
}

test("the steer box keeps its mention before what was typed while its post went", async ({
  page,
}) => {
  const board = await fakeBoard(page, { inFlight: true });
  await page.goto("/citizen/desk");
  const view = viewOf(page);
  const box = view.getByLabel("Message desk while it works");
  await expect(box).toHaveValue("@desk ");

  const send = view.getByRole("button", { name: "Send" });
  const held = await holdPosts(page);
  await box.fill("@desk also check the runners");
  await box.press("Enter");
  await expect(send).toHaveAttribute("aria-busy", "true");
  await box.press("End");
  await box.pressSequentially(" and the logs");
  held.resolve();
  await expect(send).toHaveAttribute("aria-busy", "false");
  expect(postsTo(board)).toEqual(["@desk also check the runners"]);
  await expect(box).toHaveValue("@desk and the logs");
});
