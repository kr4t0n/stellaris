import { expect, test } from "@playwright/test";
import { fakeBoard } from "./board.js";

// Headless Chromium starts with --hide-scrollbars, under which the view's scrollbar would take no
// room, and a container query counts the room it takes.
test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

/** The narrowest island in which, at each root font, a row keeps to one line: 25 root ems of list. */
const ONE_LINE: Record<number, number> = { 16: 420, 20: 520, 24: 624 };

// Three runners, or four with rig, an Antigravity runner one of whose pools a limit holds, so its
// state is `antigravity held`: one part, two words, and wider than `connected`.
for (const [runners, root] of ([3, 4] as const).flatMap((count) =>
  [16, 20, 24].map((size) => [count, size] as const),
)) {
  for (const layout of ["around", "beside"] as const) {
    test(`at a ${root} px root font no island width scrolls the runners list sideways, and every name, state, and control stays in view, with the longest state (${layout} the sky, ${runners} runners)`, async ({
      page,
    }) => {
      // 20 px is Chrome's Font size "Large", and 24 px its "Very large": the app sets no root
      // size, so the browser's scales every rem.
      await page.addInitScript(
        ({ size, chosen }) => {
          document.addEventListener("DOMContentLoaded", () => {
            document.documentElement.style.fontSize = `${size}px`;
          });
          localStorage.setItem("stellaris.boardLayout", chosen);
          // A resize observer's loop is an `error` on the window, which neither the page's errors
          // nor its console report.
          const seen: string[] = [];
          Object.assign(window, { errorsSeen: seen });
          window.addEventListener("error", (event) => seen.push(event.message));
        },
        { size: root, chosen: layout },
      );
      await page.setViewportSize({ width: 1050, height: 1400 });
      // pod's Claude is held by its limit; with its Codex paused and its board syncing, its state
      // is as long as a state gets, two CLIs' worth and the sync.
      const board = await fakeBoard(page, { quotas: "limited", pooled: runners === 4 });
      board.setSync(
        {
          phase: "copying",
          files: 6_200,
          totalFiles: 15_152,
          bytes: 11_000_000,
          totalBytes: 27_000_000,
          attempt: 1,
          startedAt: new Date(Date.now() - 90_000).toISOString(),
          updatedAt: new Date(Date.now() - 1_000).toISOString(),
        },
        "pod",
      );
      // And pod's second line is as long as a busy runner's: five capabilities, five projects.
      board.setPodHoldings(
        ["python", "node", "go", "rust", "k8s"],
        ["atlas", "handbook", "infrastructure", "nexus", "starlight"],
      );
      await page.goto("/runners");
      const list = page.getByRole("list", { name: "Registered" });
      await expect(list.getByRole("listitem")).toHaveCount(runners);
      if (runners === 4) {
        // The label names the CLI, and the title the pool.
        await expect(
          list.getByTitle(/^connected; antigravity's Claude and GPT models held by their limit /),
        ).toHaveText("antigravity held");
      }
      await list.getByRole("button", { name: "Pause codex on pod" }).click();
      await expect(list.getByTitle(/^connected; codex paused /)).toHaveText(
        "codex paused · claude held · syncing",
      );
      const handle = page.getByRole("button", { name: /^Width of the board's content/ });
      for (const state of ["marks", "remove"] as const) {
        if (state === "remove") {
          // pod's is the widest row, with two CLIs and the red Remove 6 px wider than the marks.
          await list.getByRole("button", { name: "Remove pod…" }).click();
          await expect(list.getByRole("button", { name: "Remove pod", exact: true })).toBeFocused();
        }
        // The narrowest island and the widest default, the edges of the bands where dev's rows ran
        // past the island, and of the two lines a row takes under 25 root ems. A window tall
        // enough for the whole view, four runners' two-line rows at a 24 px root included, and
        // one short enough that it scrolls, with its scrollbar.
        for (const [island, height] of [
          420, 425, 426, 440, 444, 460, 503, 519, 520, 528, 556, 572, 623, 624, 680,
        ].flatMap((width) =>
          [runners === 4 ? 1800 : 1400, 500].map((tall) => [width, tall] as const),
        )) {
          // The default content is two fifths of the window.
          await page.setViewportSize({ width: Math.round(island * 2.5), height });
          await expect(handle).toHaveAccessibleName(
            new RegExp(`^Width of the board's content, ${island} of`),
          );
          const fit = await list.evaluate(async (ul) => {
            // Two frames, as before a paint: the view tries the list whole once it observes the
            // resize, its scrollbar's coming or going included.
            await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
            const scroller = ul.closest(".overflow-y-auto");
            const outer = (scroller ?? ul).getBoundingClientRect();
            // The room inside the scroller's border, short of its scrollbar.
            const bounds = {
              left: outer.left + (scroller?.clientLeft ?? 0),
              right:
                outer.left + (scroller?.clientLeft ?? 0) + (scroller?.clientWidth ?? outer.width),
            };
            const rows = [...ul.children];
            // Each row's cells, the OS, the version, the capabilities, and the projects out of their box.
            const cells = rows.map((row) => [
              ...row.querySelectorAll(":scope > :not(.contents), :scope > .contents > *"),
            ]);
            // Each runner's name, its state, and every button in its row: the CLIs' marks, the
            // pause, the pencil, the bin, and the red Remove.
            const reached = rows.flatMap((row, at) => [
              ...[...row.querySelectorAll("button")].map(
                (button) => [button.getAttribute("aria-label") ?? "", button] as const,
              ),
              ...[...row.children[1]!.querySelectorAll(":scope > span:first-child")].map(
                (name) => [`name ${name.textContent}`, name] as const,
              ),
              [`state ${cells[at]![6]?.textContent}`, cells[at]![6]!] as const,
            ]);
            return {
              root: getComputedStyle(document.documentElement).fontSize,
              sideways:
                scroller === null ? Number.NaN : scroller.scrollWidth - scroller.clientWidth,
              scrollbar:
                scroller instanceof HTMLElement
                  ? scroller.offsetWidth - scroller.clientWidth
                  : Number.NaN,
              outside: reached
                .filter(([, element]) => {
                  const box = element.getBoundingClientRect();
                  return box.left < bounds.left - 0.5 || box.right > bounds.right + 0.5;
                })
                .map(([label]) => label),
              reached: reached.length,
              // Each row's projects' width, which on one line keeps 2 root ems, or 1.5 while the red
              // Remove shows.
              projects: cells.map((row) => row[5]?.getBoundingClientRect().width ?? Number.NaN),
              // Each row's capabilities' width.
              capabilities: cells.map((row) => row[4]?.getBoundingClientRect().width ?? Number.NaN),
              // The states cut short: only one of several parts may be, or one of several words
              // while the list lets it.
              cut: cells
                .map((row) => row[6])
                .filter((cell) => cell !== undefined && cell.scrollWidth > cell.clientWidth)
                .map((cell) => cell!.textContent),
              // Whether the list lets a state of one part but several words be cut, and whether, with
              // every such state whole, the view would scroll sideways.
              cutting: ul.hasAttribute("data-cut"),
              tight: (() => {
                const cutting = ul.hasAttribute("data-cut");
                ul.removeAttribute("data-cut");
                const tight = scroller !== null && scroller.scrollWidth > scroller.clientWidth;
                ul.toggleAttribute("data-cut", cutting);
                return tight;
              })(),
              // Whether the OS sits on the line of the runner's state, or a line of its own.
              oneLine: cells.map((row) => {
                const [os, said] = [row[2], row[6]].map((cell) => {
                  const box = cell?.getBoundingClientRect();
                  return box === undefined ? Number.NaN : box.top + box.height / 2;
                });
                return Math.abs((os ?? Number.NaN) - (said ?? Number.NaN)) < 1;
              }),
            };
          });
          const at = `${state} in a ${island} px island, ${height} px tall`;
          expect(fit.root).toBe(`${root}px`);
          expect(fit.scrollbar > 0, at).toBe(height === 500);
          expect(fit.sideways, at).toBe(0);
          expect(fit.outside, at).toEqual([]);
          // Each runner's name and state, the CLIs' marks, four or with rig's five, and each row's
          // pause, pencil, and bin, or on pod's row the red Remove in their place.
          expect(fit.reached).toBe(
            2 * runners + runners + 1 + (state === "marks" ? 3 * runners : 3 * runners - 2),
          );
          // rig's state may be cut exactly where, whole, it would scroll the view.
          expect(fit.cutting, at).toBe(fit.tight);
          // studio's `connected` and laptop's `away` stay whole; pod's long state alone is cut, and
          // rig's while the list lets it.
          expect(fit.cut, at).toEqual(
            fit.cut.filter(
              (said) =>
                said === "codex paused · claude held · syncing" ||
                (fit.cutting && said === "antigravity held"),
            ),
          );
          expect(fit.oneLine, at).toEqual(fit.oneLine.map(() => island >= ONE_LINE[root]!));
          if (island >= ONE_LINE[root]!) {
            const least = (state === "marks" ? 2 : 1.5) * root - 0.5;
            expect(Math.min(...fit.projects), at).toBeGreaterThanOrEqual(least);
            // While a state is cut on one line, the capabilities take none of the room it lacks.
            if (fit.cutting) {
              expect(fit.capabilities, at).toEqual(fit.capabilities.map(() => 0));
            }
          }
        }
      }
      expect(await page.evaluate(() => Reflect.get(window, "errorsSeen"))).toEqual([]);
    });
  }
}
