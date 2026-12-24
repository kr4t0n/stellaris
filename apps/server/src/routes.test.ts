import { appendFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Board } from "@stellaris/board-core";
import {
  addUsage,
  DashboardSchema,
  HomeFileDiffSchema,
  HomeHistorySchema,
  TokenUseSchema,
  TranscriptEntrySchema,
  TurnHistoryEntrySchema,
  UploadedImageSchema,
  type Usage,
} from "@stellaris/shared";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createApp } from "./app.js";
import { ONE_PIXEL } from "./testing/images.js";
import { addWorkRoles } from "./testing/scripted-backend.js";
import { TurnHub } from "./turn-hub.js";

const USER = { name: "user", role: "user" } as const;

function counted(input: number, output: number, cacheRead: number, cacheWrite: number): Usage {
  return {
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
  };
}

async function readSse(response: Response, wanted: number): Promise<string[]> {
  const reader = response.body?.getReader();
  if (reader === undefined) {
    throw new Error("no body");
  }
  const decoder = new TextDecoder();
  let text = "";
  const lines: string[] = [];
  while (lines.length < wanted) {
    const { value, done } = await reader.read();
    if (done) {
      break;
    }
    text += decoder.decode(value, { stream: true });
    lines.length = 0;
    for (const line of text.split("\n")) {
      if (line.startsWith("data: ") && line.length > 6) {
        lines.push(line.slice(6));
      }
    }
  }
  await reader.cancel();
  return lines;
}

describe("board server routes", () => {
  let dir: string;
  let board: Board;
  let userToken: string;
  let headers: Record<string, string>;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "stellaris-routes-"));
    const init = await Board.init(dir, { name: "routes" });
    board = init.board;
    userToken = init.userToken;
    headers = { authorization: `Bearer ${userToken}`, "content-type": "application/json" };
    await board.addProject(USER, { slug: "demo", channels: ["general", "dev"] });
    await addWorkRoles(board);
    await board.addAgent(USER, {
      name: "eng-1",
      role: "engineer",
      cli: "claude",
      memberships: ["demo"],
    });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("signs the user in with GitHub when the login is on the list, and out again", async () => {
    let login = "Kr4t0n";
    const asked: string[] = [];
    const github: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      asked.push(url);
      if (url === "https://github.com/login/oauth/access_token") {
        const body = typeof init?.body === "string" ? init.body : "{}";
        const { code } = z.object({ code: z.string() }).parse(JSON.parse(body));
        // GitHub answers a bad code with 200 and an error.
        return Response.json(
          code === "good" ? { access_token: "gho_test" } : { error: "bad_verification_code" },
        );
      }
      const id = login === "kr4t0n" ? 1001 : 666;
      // A picture anywhere but GitHub's avatar host is not kept.
      const avatar =
        login === "mallory"
          ? "https://evil.example/mallory.png"
          : `https://avatars.githubusercontent.com/u/${id}?v=4`;
      return url === "https://api.github.com/user"
        ? Response.json({ login, id, avatar_url: avatar })
        : new Response("unexpected", { status: 500 });
    };
    const app = createApp({
      board,
      version: "t",
      signIn: {
        github: {
          clientId: "Iv1.test",
          clientSecret: "secret",
          users: ["kr4t0n"],
          appleAppId: null,
        },
        fetch: github,
      },
    });
    expect(await (await app.request("/auth/config")).json()).toEqual({
      github: true,
      appLanding: false,
    });

    const leave = async (next: string): Promise<string> => {
      const response = await app.request(`/auth/github?next=${encodeURIComponent(next)}`);
      expect(response.status).toBe(302);
      const authorize = new URL(response.headers.get("location") ?? "");
      expect(`${authorize.origin}${authorize.pathname}`).toBe(
        "https://github.com/login/oauth/authorize",
      );
      expect(authorize.searchParams.get("client_id")).toBe("Iv1.test");
      // GitHub sends the browser to the one callback the OAuth app registers.
      expect(authorize.searchParams.has("redirect_uri")).toBe(false);
      return authorize.searchParams.get("state") ?? "";
    };
    const back = async (state: string, code = "good"): Promise<string> => {
      const response = await app.request(`/auth/github/callback?code=${code}&state=${state}`);
      expect(response.status).toBe(302);
      return response.headers.get("location") ?? "";
    };

    const state = await leave("/runners?code=BCDF-GHJK");
    const landing = await back(state);
    expect(landing).toMatch(/^\/runners\?code=BCDF-GHJK#session=/);
    const token = decodeURIComponent(landing.split("#session=")[1] ?? "");
    const me = await app.request("/api/me", { headers: { authorization: `Bearer ${token}` } });
    expect(await me.json()).toEqual({
      ...USER,
      signIn: { login: "Kr4t0n", avatarUrl: "https://avatars.githubusercontent.com/u/666?v=4" },
    });
    // A state is good for one return.
    expect(await back(state)).toBe("/#signin-error=expired");

    expect(await back(await leave("/"), "stale")).toBe("/#signin-error=github");
    login = "mallory";
    expect(await back(await leave("/"))).toBe("/#signin-error=not-allowed");
    // A listed id lets its account in under any login.
    const byId = createApp({
      board,
      version: "t",
      signIn: {
        github: { clientId: "Iv1.test", clientSecret: "secret", users: ["666"], appleAppId: null },
        fetch: github,
      },
    });
    const idState = new URL(
      (await byId.request("/auth/github")).headers.get("location") ?? "",
    ).searchParams.get("state");
    const idLanding = await byId.request(`/auth/github/callback?code=good&state=${idState}`);
    expect(idLanding.headers.get("location")).toMatch(/^\/#session=/);
    const idToken = decodeURIComponent(
      idLanding.headers.get("location")?.split("#session=")[1] ?? "",
    );
    const idMe = await byId.request("/api/me", { headers: { authorization: `Bearer ${idToken}` } });
    expect(await idMe.json()).toEqual({
      ...USER,
      signIn: { login: "mallory", avatarUrl: "https://github.com/mallory.png" },
    });
    // Only a path on the board is somewhere to land.
    login = "kr4t0n";
    expect(await back(await leave("//evil.example/"))).toMatch(/^\/#session=/);
    expect(asked.every((url) => url.startsWith("https://"))).toBe(true);

    const out = await app.request("/api/sign-in", {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(await out.json()).toEqual({ signedOut: true });
    expect(
      (await app.request("/api/me", { headers: { authorization: `Bearer ${token}` } })).status,
    ).toBe(401);
    // The user's own token is no sign-in, and signing out leaves it valid.
    expect(await (await app.request("/api/sign-in", { method: "DELETE", headers })).json()).toEqual(
      { signedOut: false },
    );
    expect(await (await app.request("/api/me", { headers })).json()).toEqual(USER);
  });

  it("limits how many sign-ins one address may start", async () => {
    const app = createApp({
      board,
      version: "t",
      trustedProxies: 1,
      signIn: {
        github: {
          clientId: "Iv1.test",
          clientSecret: "secret",
          users: ["kr4t0n"],
          appleAppId: null,
        },
      },
    });
    const start = (address: string) =>
      app.request("/auth/github", { headers: { "x-forwarded-for": address } });
    for (let n = 0; n < 20; n += 1) {
      expect((await start("198.51.100.1")).status).toBe(302);
    }
    expect((await start("198.51.100.1")).status).toBe(429);
    expect((await start("198.51.100.2")).status).toBe(302);
    // Only starting is limited; the board's own config is not.
    expect((await app.request("/auth/config")).status).toBe(200);
  });

  it("limits the app's code trades per address as it limits starting a sign-in", async () => {
    const app = createApp({
      board,
      version: "t",
      trustedProxies: 1,
      signIn: {
        github: {
          clientId: "Iv1.test",
          clientSecret: "secret",
          users: ["kr4t0n"],
          appleAppId: "ABCDE12345.com.example.app",
        },
      },
    });
    const trade = (address: string) =>
      app.request("/auth/app/token", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": address },
        body: JSON.stringify({ code: "unknown", code_verifier: "v".repeat(43) }),
      });
    for (let n = 0; n < 20; n += 1) {
      expect((await trade("198.51.100.1")).status).toBe(400);
    }
    expect((await trade("198.51.100.1")).status).toBe(429);
    expect((await trade("198.51.100.2")).status).toBe(400);
  });

  it("offers no GitHub sign-in unless it is configured", async () => {
    const app = createApp({ board, version: "t" });
    expect(await (await app.request("/auth/config")).json()).toEqual({
      github: false,
      appLanding: false,
    });
    expect((await app.request("/auth/github")).status).toBe(404);
  });

  it("serves Apple's association file ahead of the interface, only on a board that names the app", async () => {
    const web = path.join(dir, "web");
    await mkdir(web, { recursive: true });
    await writeFile(path.join(web, "index.html"), "<html>sky</html>", "utf8");
    const github = { clientId: "Iv1.test", clientSecret: "secret", users: ["kr4t0n"] };
    const association = (appleAppId: string | null) =>
      createApp({
        board,
        version: "t",
        webDir: web,
        signIn: { github: { ...github, appleAppId } },
      }).request("/.well-known/apple-app-site-association");

    const named = await association("ABCDE12345.com.example.app");
    expect(named.status).toBe(200);
    expect(named.headers.get("content-type")).toBe("application/json");
    expect(named.headers.get("location")).toBeNull();
    expect(await named.json()).toEqual({
      webcredentials: { apps: ["ABCDE12345.com.example.app"] },
    });
    // Without an app, a 404 rather than the interface's page.
    for (const answer of [
      await association(null),
      await createApp({ board, version: "t", webDir: web }).request(
        "/.well-known/apple-app-site-association",
      ),
    ]) {
      expect(answer.status).toBe(404);
      expect(await answer.text()).not.toContain("sky");
    }
    // Nor does the interface answer at the app's landing.
    const landing = await createApp({ board, version: "t", webDir: web }).request(
      "/auth/app/signin",
    );
    expect(landing.status).toBe(404);
    expect(await landing.text()).not.toContain("sky");
  });

  it("exposes scheduler state with pause, resume, and manual wakes", async () => {
    const app = createApp({
      board,
      version: "t",
      scheduler: { pendingPairs: ["eng-1/demo"], runningPairs: [] },
    });
    const state = z.object({
      paused: z.boolean(),
      running: z.array(z.string()),
      pending: z.array(z.string()),
    });
    expect(state.parse(await (await app.request("/api/scheduler", { headers })).json())).toEqual({
      paused: false,
      running: [],
      pending: ["eng-1/demo"],
    });
    expect((await app.request("/api/pause", { method: "POST", headers })).status).toBe(200);
    expect(
      state.parse(await (await app.request("/api/scheduler", { headers })).json()).paused,
    ).toBe(true);
    expect((await app.request("/api/resume", { method: "POST", headers })).status).toBe(200);

    const wake = await app.request("/api/wake", {
      method: "POST",
      headers,
      body: JSON.stringify({ agent: "eng-1", project: "demo", reason: "from the ui" }),
    });
    expect(wake.status).toBe(200);
    expect(z.object({ type: z.string() }).parse(await wake.json()).type).toBe("wake.requested");

    const engToken = (
      await board.addAgent(USER, { name: "eng-2", role: "engineer", cli: "claude" })
    ).token;
    const forbidden = await app.request("/api/pause", {
      method: "POST",
      headers: { authorization: `Bearer ${engToken}` },
    });
    expect(forbidden.status).toBe(403);
  });

  it("serves dashboards, runners, roles, and proposals, and no inbox", async () => {
    const app = createApp({ board, version: "t" });
    const readDashboard = async () =>
      DashboardSchema.parse(
        await (await app.request("/api/projects/demo/dashboard", { headers })).json(),
      );
    expect(await readDashboard()).toMatchObject({ project: "demo", revision: 0 });
    const updated = await app.request("/api/verbs/update_dashboard", {
      method: "POST",
      headers,
      body: JSON.stringify({ project: "demo", body: "# Demo\n\nGreen.", revision: 0 }),
    });
    expect(updated.status).toBe(200);
    expect(await readDashboard()).toMatchObject({ revision: 1, updatedBy: "user" });
    // The server's own release, which the runners view compares each runner's with.
    expect(await (await app.request("/api/version", { headers })).json()).toEqual({
      version: "t",
    });
    // A society starts with no runner; the user adds one and is shown its token once.
    expect(await (await app.request("/api/runners", { headers })).json()).toEqual([]);
    const added = z.object({ runner: z.object({ name: z.string() }), token: z.string() }).parse(
      await (
        await app.request("/api/runners", {
          method: "POST",
          headers,
          body: JSON.stringify({ name: "pod" }),
        })
      ).json(),
    );
    expect(added.runner.name).toBe("pod");
    expect(board.resolveRunnerToken(added.token)).toBe("pod");
    expect(await (await app.request("/api/runners", { headers })).json()).toMatchObject([
      { name: "pod", status: "disconnected" },
    ]);
    expect(
      z
        .array(z.object({ name: z.string() }))
        .parse(await (await app.request("/api/roles", { headers })).json()),
    ).toHaveLength(5);

    await board.propose(
      { name: "eng-1", role: "engineer" },
      { kind: "channel", charter: { project: "demo", name: "design", purpose: "Design talk" } },
    );
    const proposals = z
      .array(z.object({ status: z.string(), kind: z.string() }))
      .parse(await (await app.request("/api/proposals", { headers })).json());
    expect(proposals).toEqual(
      [{ status: "proposed", kind: "channel" }].map((p) => expect.objectContaining(p)),
    );

    // The digest is the agents' view, read by the runner; the user follows the board itself.
    expect((await app.request("/api/inbox", { headers })).status).toBe(404);
  });

  it("retires members, edits charters, opens channels, and lists signals", async () => {
    const app = createApp({ board, version: "t" });
    const charter = await app.request("/api/roles/engineer", {
      method: "PUT",
      headers,
      body: JSON.stringify({ ...(await board.readRole("engineer")), maxReplicas: 2 }),
    });
    expect(charter.status).toBe(200);
    expect(z.object({ maxReplicas: z.number() }).parse(await charter.json()).maxReplicas).toBe(2);

    const channel = await app.request("/api/channels", {
      method: "POST",
      headers,
      body: JSON.stringify({ project: "demo", name: "design", purpose: "Design talk" }),
    });
    expect(await channel.json()).toEqual({ channel: "demo/design" });
    expect((await board.readProject("demo")).channels).toContain("design");

    const engToken = (
      await board.addAgent(USER, { name: "eng-2", role: "engineer", cli: "claude" })
    ).token;
    const forbidden = await app.request("/api/agents/eng-1/retire", {
      method: "POST",
      headers: { authorization: `Bearer ${engToken}`, "content-type": "application/json" },
      body: JSON.stringify({ reason: "no" }),
    });
    expect(forbidden.status).toBe(403);
    const retired = await app.request("/api/agents/eng-1/retire", {
      method: "POST",
      headers,
      body: JSON.stringify({ reason: "idle" }),
    });
    expect(retired.status).toBe(200);
    const payload: unknown = await retired.json();
    const agent = z.object({ status: z.string(), retiredReason: z.string() }).parse(payload);
    expect(agent).toEqual({ status: "retired", retiredReason: "idle" });
    expect(JSON.stringify(payload)).not.toContain("tokenHash");

    await board.publishSignal({
      kind: "idle_member",
      key: "idle_member:eng-1",
      summary: "eng-1 has not completed a turn for 3d",
      value: 3,
    });
    const signals = z
      .array(z.object({ signal: z.object({ kind: z.string() }) }))
      .parse(await (await app.request("/api/signals?limit=5", { headers })).json());
    expect(signals.map((record) => record.signal.kind)).toEqual(["idle_member"]);
  });

  it("sets crons through their verbs, lists them, and sets the society's time zone for the user alone", async () => {
    const app = createApp({ board, version: "t" });
    const created = await app.request("/api/verbs/create_cron", {
      method: "POST",
      headers,
      body: JSON.stringify({
        title: "Morning report",
        note: "Post what changed overnight.",
        cron: "0 9 * * 1-5",
        agent: "eng-1",
        project: "demo",
      }),
    });
    expect(created.status).toBe(200);
    const listed = z
      .array(z.object({ agent: z.string(), scope: z.string(), note: z.string() }))
      .parse(await (await app.request("/api/crons", { headers })).json());
    expect(listed).toEqual([
      { agent: "eng-1", scope: "demo", note: "Post what changed overnight." },
    ]);
    const tooOften = await app.request("/api/verbs/create_cron", {
      method: "POST",
      headers,
      body: JSON.stringify({ title: "x", note: "x", cron: "* * * * *", agent: "eng-1" }),
    });
    expect(tooOften.status).toBe(400);

    const zone = await app.request("/api/society/timezone", {
      method: "PUT",
      headers,
      body: JSON.stringify({ timezone: "Asia/Shanghai" }),
    });
    expect(z.object({ timezone: z.string() }).parse(await zone.json()).timezone).toBe(
      "Asia/Shanghai",
    );
    const unknown = await app.request("/api/society/timezone", {
      method: "PUT",
      headers,
      body: JSON.stringify({ timezone: "Mars/Olympus" }),
    });
    expect(unknown.status).toBe(400);
    const engToken = (
      await board.addAgent(USER, { name: "eng-2", role: "engineer", cli: "claude" })
    ).token;
    const forbidden = await app.request("/api/society/timezone", {
      method: "PUT",
      headers: { authorization: `Bearer ${engToken}`, "content-type": "application/json" },
      body: JSON.stringify({ timezone: "UTC" }),
    });
    expect(forbidden.status).toBe(403);
  });

  it("looks up messages by id for the text that names them", async () => {
    const app = createApp({ board, version: "t" });
    const posted = await board.postMessage(USER, { channel: "demo/general", body: "plan" });
    const missing = "01M3ZZZZZZZZZZZZZZZZZZZZZZ";
    const found = await app.request(`/api/messages?ids=${posted.id},${missing}`, { headers });
    expect(await found.json()).toEqual([
      { id: posted.id, author: "user", channel: "demo/general", ts: posted.ts },
    ]);
    expect((await app.request("/api/messages?ids=not-an-id", { headers })).status).toBe(400);
    expect((await app.request("/api/messages", { headers })).status).toBe(400);
  });

  it("keeps an image the user posts as its bytes, of the four kinds a turn may upload, and serves it back", async () => {
    const app = createApp({ board, version: "t" });
    const post = (body: Uint8Array, query = "", token: string | null = userToken, type = "") =>
      app.request(`/api/images${query}`, {
        method: "POST",
        headers: {
          ...(type === "" ? {} : { "content-type": type }),
          ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        },
        body,
      });
    const Answer = z.object({ error: z.string(), message: z.string() });
    const kept = () =>
      board.readEvents(null, 1_000).then((events) => {
        return events.filter((event) => event.type === "image.uploaded").length;
      });
    // Each kind by its first bytes, whatever the request's content type says.
    const images: Array<{ type: string; bytes: Buffer; sent: string }> = [
      { type: "png", bytes: ONE_PIXEL.png, sent: "image/png" },
      { type: "jpeg", bytes: ONE_PIXEL.jpeg, sent: "image/jpeg" },
      { type: "gif", bytes: ONE_PIXEL.gif, sent: "" },
      { type: "webp", bytes: ONE_PIXEL.webp, sent: "application/octet-stream" },
    ];
    const png = images[0]?.bytes ?? Buffer.alloc(0);
    for (const image of images) {
      const name = `shot.${image.type}`;
      const answer = await post(image.bytes, `?name=${name}`, userToken, image.sent);
      expect(answer.status).toBe(200);
      const uploaded = UploadedImageSchema.parse(await answer.json());
      expect(uploaded).toEqual({
        id: uploaded.id,
        type: image.type,
        size: image.bytes.length,
        markdown: `![${name}](image:${uploaded.id})`,
      });
      const served = await app.request(`/api/images/${uploaded.id}`, { headers });
      expect(served.headers.get("content-type")).toBe(`image/${image.type}`);
      expect(Buffer.from(await served.arrayBuffer())).toEqual(image.bytes);
    }
    expect(await kept()).toBe(4);
    // A camera's photo comes back without its camera, place, or notes, and turned as it was; one
    // cut short is refused, since its metadata can't be told from its picture.
    const table = z
      .object({ name: z.string(), image: z.base64(), kept: z.base64().nullable() })
      .array()
      .parse(
        JSON.parse(
          await readFile(
            new URL("../../ios/fixtures/cases/image-metadata.json", import.meta.url),
            "utf8",
          ),
        ),
      );
    const photo = table.find((each) => each.name === "a camera's JPEG");
    const answer = await post(Buffer.from(photo?.image ?? "", "base64"), "?name=photo.jpg");
    expect(answer.status).toBe(200);
    const photoId = UploadedImageSchema.parse(await answer.json()).id;
    const served = await app.request(`/api/images/${photoId}`, { headers });
    expect(Buffer.from(await served.arrayBuffer()).toString("base64")).toBe(photo?.kept);
    const cut = table.find((each) => each.name === "a JPEG cut at byte 169 of 170");
    const refused = await post(Buffer.from(cut?.image ?? "", "base64"), "?name=photo.jpg");
    expect(refused.status).toBe(400);
    expect(Answer.parse(await refused.json())).toEqual({
      error: "VALIDATION",
      message:
        "photo.jpg does not read to its end as a JPEG, so its metadata cannot be told from its picture; save it again and send that copy",
    });
    expect(await kept()).toBe(5);
    const named = UploadedImageSchema.parse(
      await (await post(png, `?name=${encodeURIComponent("a [b]\\c\nd`e`.png")}`)).json(),
    );
    expect(named.markdown).toBe(`![a bcde.png](image:${named.id})`);
    const unnamed = UploadedImageSchema.parse(await (await post(png)).json());
    expect(unnamed.markdown).toBe(`![](image:${unnamed.id})`);
    expect(await kept()).toBe(7);

    // No document posing as an image, nor nothing at all.
    const svg = await post(
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
      "?name=shape.svg",
      userToken,
      "image/svg+xml",
    );
    expect(svg.status).toBe(400);
    expect(Answer.parse(await svg.json())).toEqual({
      error: "VALIDATION",
      message: "shape.svg is not a PNG, JPEG, GIF, or WebP image by its first bytes",
    });
    const empty = await post(new Uint8Array());
    expect(empty.status).toBe(400);
    expect(Answer.parse(await empty.json()).message).toBe(
      "the image is not a PNG, JPEG, GIF, or WebP image by its first bytes",
    );
    expect((await post(png, `?name=${"x".repeat(1025)}`)).status).toBe(400);
    // Only the user posts bytes: no token, a stranger's, or a citizen's turn, which uploads with
    // upload_image instead.
    expect((await post(png, "", null)).status).toBe(401);
    expect((await post(png, "", "stl_nothing")).status).toBe(401);
    const turn = board.issueTurnToken("eng-1", "engineer", 60_000, "demo");
    const citizen = await post(png, "?name=shot.png", turn);
    expect(citizen.status).toBe(403);
    expect(Answer.parse(await citizen.json())).toEqual({
      error: "FORBIDDEN",
      message: "only the user posts an image's bytes",
    });
    expect(await kept()).toBe(7);
  });

  it("serves knowledge per project and for the society, the society's skills, and reflection wakes", async () => {
    const app = createApp({ board, version: "t" });
    await board.writeKnowledge(USER, {
      project: "demo",
      topic: "testing",
      body: "Run the tests with uv.",
      revision: 0,
    });
    await board.writeKnowledge(USER, {
      project: null,
      topic: "norms",
      body: "Be brief.",
      revision: 0,
    });
    const topics = z.array(
      z.object({ topic: z.string(), project: z.string().nullable(), body: z.string() }),
    );
    expect(
      topics.parse(await (await app.request("/api/projects/demo/knowledge", { headers })).json()),
    ).toMatchObject([
      {
        topic: "testing",
        project: "demo",
        body: expect.stringContaining("Run the tests with uv."),
      },
    ]);
    expect(
      topics.parse(await (await app.request("/api/society/knowledge", { headers })).json()),
    ).toMatchObject([{ topic: "norms", project: null }]);

    // A skill is the folder its proposer's home holds, as a runner's push after a turn leaves it.
    const home = board.paths.agent("eng-1");
    const commitHome = async (): Promise<void> => {
      await execa("git", ["add", "--all"], { cwd: home });
      await execa("git", ["-c", "user.name=e", "-c", "user.email=e@x", "commit", "-qm", "t"], {
        cwd: home,
      });
    };
    await mkdir(path.join(home, "skills", "release"), { recursive: true });
    await writeFile(path.join(home, "skills", "release", "SKILL.md"), "Tag, build, publish.\n");
    await commitHome();
    const proposal = await board.propose(
      { name: "eng-1", role: "engineer" },
      {
        kind: "skill",
        charter: { name: "release", summary: "Cut a release" },
        rationale: "Every project releases the same way.",
      },
    );
    const stewToken = (await board.addAgent(USER, { name: "stew", role: "steward", cli: "claude" }))
      .token;
    await board.approve({ name: "stew", role: "steward" }, { proposal_id: proposal.id });
    const skills = z
      .array(z.object({ name: z.string(), summary: z.string(), scope: z.string() }))
      .parse(await (await app.request("/api/skills", { headers })).json());
    expect(skills).toMatchObject([{ name: "release", summary: "Cut a release", scope: "society" }]);
    expect(stewToken).toMatch(/^stl_/);

    // A society skill's folder is read as it is published, and never through a link out of it.
    const published = board.paths.societySkill("release");
    await writeFile(path.join(dir, "secret.txt"), "the secret\n");
    await symlink(path.join(dir, "secret.txt"), path.join(published, "leak.md"));
    await symlink(dir, path.join(published, "data"));
    const release = await app.request("/api/skills/release/files", { headers });
    expect(release.status).toBe(200);
    expect(await release.json()).toEqual([
      {
        path: "SKILL.md",
        size: expect.any(Number),
        executable: false,
        text: expect.stringContaining("Tag, build, publish."),
        truncated: false,
      },
    ]);
    // A folder that is itself a link is no skill of the society, whatever it holds.
    await symlink(published, path.join(board.paths.societySkills(), "linked"));
    expect((await app.request("/api/skills/linked/files", { headers })).status).toBe(404);
    expect((await app.request("/api/skills/nothing/files", { headers })).status).toBe(404);
    expect((await app.request("/api/skills/..%2Fproposals/files", { headers })).status).toBe(400);

    // A skill proposed as a folder of its proposer's home is read with each file's text.
    await mkdir(path.join(home, "skills", "triage", "scripts"), { recursive: true });
    await writeFile(
      path.join(home, "skills", "triage", "SKILL.md"),
      "# Triage\n\nRun the script.\n",
    );
    await writeFile(path.join(home, "skills", "triage", "scripts", "go.sh"), "#!/bin/sh\n", {
      mode: 0o755,
    });
    await commitHome();
    const folder = await board.propose(
      { name: "eng-1", role: "engineer" },
      { kind: "skill", charter: { name: "triage", summary: "Triage" }, rationale: "x" },
    );
    const files = await app.request(`/api/proposals/${folder.id}/files`, { headers });
    expect(await files.json()).toEqual([
      {
        path: "SKILL.md",
        size: 26,
        executable: false,
        text: "# Triage\n\nRun the script.\n",
        truncated: false,
      },
      { path: "scripts/go.sh", size: 10, executable: true, text: "#!/bin/sh\n", truncated: false },
    ]);
    expect(
      await (await app.request(`/api/proposals/${proposal.id}/files`, { headers })).json(),
    ).toEqual([
      {
        path: "SKILL.md",
        size: 21,
        executable: false,
        text: "Tag, build, publish.\n",
        truncated: false,
      },
    ]);
    expect((await app.request("/api/proposals/..%2Fx/files", { headers })).status).toBe(400);

    const wake = await app.request("/api/wake", {
      method: "POST",
      headers,
      body: JSON.stringify({ agent: "eng-1", project: "demo", kind: "reflection" }),
    });
    expect(wake.status).toBe(200);
    expect(
      z.object({ payload: z.object({ kind: z.string() }) }).parse(await wake.json()).payload.kind,
    ).toBe("reflection");
  });

  it("switches a citizen's CLI with its model and effort, for the user alone, and lists the models of a CLI to switch it to", async () => {
    const asked: Array<[string, string[]]> = [];
    const app = createApp({
      board,
      version: "t",
      models: {
        list: (cli, prefer = []) => {
          asked.push([cli, [...prefer]]);
          return Promise.resolve({ runner: prefer[0] ?? "any", cli, models: [] });
        },
      },
    });
    await board.addRunner(USER, "laptop");
    await board.markRunner("laptop", { status: "connected", clis: ["claude", "codex"] });
    await board.setAgentRunner(USER, "eng-1", "laptop");
    await board.setAgentModel(USER, "eng-1", "sonnet");
    const models = (query: string) => app.request(`/api/agents/eng-1/models${query}`, { headers });
    expect(await (await models("?cli=codex")).json()).toMatchObject({
      runner: "laptop",
      cli: "codex",
    });
    expect((await models("?cli=gemini")).status).toBe(400);
    await models("");
    expect(asked).toEqual([
      ["codex", ["laptop"]],
      ["claude", ["laptop"]],
    ]);

    const switchTo = (body: unknown, token = userToken) =>
      app.request("/api/agents/eng-1/cli", {
        method: "PUT",
        headers: { ...headers, authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
    const switched = await switchTo({ cli: "codex", model: "gpt-5.5", effort: "xhigh" });
    expect(switched.status).toBe(200);
    const agent = z.record(z.string(), z.unknown()).parse(await switched.json());
    expect(agent).toMatchObject({ cli: "codex", model: "gpt-5.5", effort: "xhigh" });
    expect(agent["tokenHash"]).toBeUndefined();
    await models("");
    expect(asked.at(-1)).toEqual(["codex", ["laptop"]]);

    const refused = async (body: unknown, status: number, answer: object) => {
      const response = await switchTo(body);
      expect([response.status, await response.json()]).toMatchObject([status, answer]);
    };
    const invalid = { error: "VALIDATION" };
    await refused({ cli: "codex" }, 409, {
      error: "INVALID_STATE",
      message: "eng-1 runs on codex already",
    });
    await refused({ cli: "gemini" }, 400, invalid);
    await refused({ cli: "claude", model: "two words" }, 400, invalid);
    await refused({ cli: "claude", effort: "High" }, 400, invalid);
    await refused({ model: "sonnet" }, 400, invalid);
    const turn = board.issueTurnToken("eng-1", "engineer", 60_000, "demo");
    expect((await switchTo({ cli: "claude" }, turn)).status).toBe(403);
    expect((await board.readAgent("eng-1")).cli).toBe("codex");

    // Neither given, both go back to the new CLI's defaults.
    expect((await switchTo({ cli: "claude", model: null })).status).toBe(200);
    const back = await board.readAgent("eng-1");
    expect([back.cli, back.model, back.effort]).toEqual(["claude", undefined, undefined]);

    // A runner where one of its projects lives lacks the CLI.
    await board.addRunner(USER, "mini");
    await board.markRunner("mini", { status: "connected", clis: ["claude"] });
    await board.placeProject("demo", "mini");
    await refused({ cli: "codex" }, 409, {
      error: "INVALID_STATE",
      message: "eng-1 cannot switch to codex: demo lives on runner mini, which offers only claude",
    });
  });

  it("lists each CLI's models and sets a citizen's model for its next turn", async () => {
    const app = createApp({
      board,
      version: "t",
      models: {
        list: (cli, prefer = []) =>
          Promise.resolve({
            runner: prefer[0] ?? "any",
            cli,
            models:
              cli === "claude"
                ? [
                    {
                      id: "sonnet",
                      name: "Sonnet 5",
                      description: "",
                      isDefault: false,
                      efforts: [],
                    },
                  ]
                : [],
          }),
      },
    });
    expect(
      z
        .array(z.object({ id: z.string() }))
        .parse(await (await app.request("/api/models/claude", { headers })).json()),
    ).toEqual([expect.objectContaining({ id: "sonnet" })]);
    expect((await app.request("/api/models/gemini", { headers })).status).toBe(400);

    // A citizen's list comes from the runner its turns run on, which the answer names.
    const listed = async (name: string) => {
      const response = await app.request(`/api/agents/${name}/models`, { headers });
      return {
        status: response.status,
        body: z
          .object({ runner: z.string(), cli: z.string(), models: z.array(z.unknown()) })
          .partial()
          .parse(await response.json()),
      };
    };
    expect((await listed("eng-1")).body).toMatchObject({ runner: "any", cli: "claude" });
    await board.addRunner(USER, "laptop");
    await board.setAgentRunner(USER, "eng-1", "laptop");
    expect((await listed("eng-1")).body.runner).toBe("laptop");
    expect((await listed("user")).status).toBe(409);

    const set = await app.request("/api/agents/eng-1/model", {
      method: "PUT",
      headers,
      body: JSON.stringify({ model: "sonnet" }),
    });
    expect(set.status).toBe(200);
    const agent = z.record(z.string(), z.unknown()).parse(await set.json());
    expect(agent["model"]).toBe("sonnet");
    expect(agent["tokenHash"]).toBeUndefined();
    expect((await board.readAgent("eng-1")).model).toBe("sonnet");

    const cleared = await app.request("/api/agents/eng-1/model", {
      method: "PUT",
      headers,
      body: JSON.stringify({ model: null }),
    });
    expect(cleared.status).toBe(200);
    expect((await board.readAgent("eng-1")).model).toBeUndefined();
    expect(
      (
        await app.request("/api/agents/eng-1/model", {
          method: "PUT",
          headers,
          body: JSON.stringify({ model: "two words" }),
        })
      ).status,
    ).toBe(400);

    const effort = (body: unknown) =>
      app.request("/api/agents/eng-1/effort", {
        method: "PUT",
        headers,
        body: JSON.stringify(body),
      });
    const high = await effort({ effort: "high" });
    expect(high.status).toBe(200);
    expect(z.object({ effort: z.string() }).parse(await high.json()).effort).toBe("high");
    expect((await board.readAgent("eng-1")).effort).toBe("high");
    expect((await effort({ effort: null })).status).toBe(200);
    expect((await board.readAgent("eng-1")).effort).toBeUndefined();
    expect((await effort({ effort: "Very High" })).status).toBe(400);
  });

  it("serves a citizen's turn history and memory core", async () => {
    const app = createApp({ board, version: "t" });
    const turn = {
      agent: "eng-1",
      project: "demo",
      runner: "server",
      cli: "claude" as const,
      session: "s",
      trigger: { kind: "mention" as const, from: "user", fromUser: true, reason: "asked" },
      startedAt: "2026-09-28T10:00:00.000Z",
      endedAt: "2026-09-28T10:01:00.000Z",
      exitReason: "completed" as const,
      status: {
        summary: "shipped it",
        claimsHeld: [],
        blockedOn: [],
        needsUserDecision: false,
        memoryUpdated: false,
      },
      error: null,
      usage: null,
      costUsd: 0.25,
      toolCalls: 3,
      model: "claude-sonnet-5",
    };
    const begun = await board.beginTurn(turn);
    const steps = [
      {
        ts: "2026-09-28T10:00:05.000Z",
        event: { type: "tool_call", name: "Bash", input: { command: "ls" } },
      },
      {
        ts: "2026-09-28T10:00:06.000Z",
        event: { type: "tool_result", name: "Bash", ok: true, output: "src" },
      },
    ] as const;
    await board.finishTurn(begun, [...steps]);
    const second = await board.beginTurn({ ...turn, startedAt: "2026-09-28T11:00:00.000Z" });
    await board.finishTurn({
      ...second,
      exitReason: "error",
      status: null,
      error: "boom",
    });
    const turns = TurnHistoryEntrySchema.array().parse(
      await (await app.request("/api/agents/eng-1/turns?limit=10", { headers })).json(),
    );
    expect(turns).toEqual([
      expect.objectContaining({
        outcome: "completed",
        trigger: "mention",
        costUsd: 0.25,
        model: "claude-sonnet-5",
        summary: "shipped it",
        toolCalls: 3,
      }),
      expect.objectContaining({ outcome: "failed", error: "boom" }),
    ]);
    // Each finished turn is paired with the start the log recorded for its scope.
    for (const entry of turns) {
      expect(entry.startedAt !== undefined && entry.startedAt <= entry.ts).toBe(true);
    }
    // The first turn kept its steps under the id the board gave it when it began.
    expect(turns[0]?.turnId).toBe(begun.id);
    expect(
      TranscriptEntrySchema.array().parse(
        await (await app.request(`/api/agents/eng-1/turns/${begun.id}`, { headers })).json(),
      ),
    ).toEqual(steps);
    expect(turns[1]?.turnId).toBeDefined();
    expect(
      (await app.request(`/api/agents/eng-1/turns/${turns[1]?.turnId}`, { headers })).status,
    ).toBe(404);
    expect((await app.request("/api/agents/eng-1/turns/..%2F..%2Fagent", { headers })).status).toBe(
      404,
    );
    expect(
      z
        .array(z.unknown())
        .parse(await (await app.request("/api/agents/eng-1/skills", { headers })).json()),
    ).toEqual([]);
    expect((await app.request("/api/agents/nobody/skills", { headers })).status).toBe(404);
    expect(
      z
        .object({ body: z.string() })
        .parse(await (await app.request("/api/agents/eng-1/memory", { headers })).json()).body,
    ).toContain("Core memory");
    expect((await app.request("/api/agents/nobody/memory", { headers })).status).toBe(404);
    const conflicts = async (): Promise<unknown> =>
      (await app.request("/api/agents/eng-1/conflicts", { headers })).json();
    expect(await conflicts()).toEqual([]);
    // A copy the home's history does not hold yet is as old as the file.
    await writeFile(
      path.join(board.paths.agent("eng-1"), "memory", "core.md.conflict-0000ABCD"),
      "- mine\n",
      "utf8",
    );
    expect(await conflicts()).toEqual([
      {
        path: "memory/core.md.conflict-0000ABCD",
        file: "memory/core.md",
        since: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
      },
    ]);
    expect((await app.request("/api/agents/nobody/conflicts", { headers })).status).toBe(404);

    // The home's history so far is the board creating it, and each change opens to its patch.
    const history = HomeHistorySchema.parse(
      await (await app.request("/api/agents/eng-1/history?limit=10", { headers })).json(),
    );
    expect(history.more).toBe(false);
    expect(history.changes.map((change) => [change.kind, change.subject])).toEqual([
      ["board", "home: created by the board"],
    ]);
    const created = history.changes[0]?.commit ?? "";
    const files = HomeFileDiffSchema.array().parse(
      await (await app.request(`/api/agents/eng-1/history/${created}`, { headers })).json(),
    );
    expect(files.map((file) => file.path)).toContain("memory/core.md");
    for (const wrong of ["0".repeat(40), "HEAD", "--output=x"]) {
      expect(
        (await app.request(`/api/agents/eng-1/history/${encodeURIComponent(wrong)}`, { headers }))
          .status,
      ).toBe(404);
    }
    expect((await app.request("/api/agents/eng-1/history?limit=0", { headers })).status).toBe(400);
    expect((await app.request("/api/agents/nobody/history", { headers })).status).toBe(404);
  });

  it("serves the roster with profiles and the runner's resident pairs", async () => {
    const app = createApp({
      board,
      version: "t",
      scheduler: {
        pendingPairs: [],
        runningPairs: [],
        residentPairs: ["desk/society"],
        activeSignals: ["backlog:demo:engineer"],
      },
    });
    const members = z
      .array(z.object({ name: z.string(), role: z.string(), profile: z.string() }))
      .parse(await (await app.request("/api/members", { headers })).json());
    expect(members.map((m) => m.name).toSorted()).toEqual(["eng-1", "user"]);
    expect(members.find((m) => m.name === "eng-1")?.profile).toContain("# Profile");
    expect(JSON.stringify(members)).not.toContain("tokenHash");
    const state = z
      .object({ resident: z.array(z.string()), signals: z.array(z.string()) })
      .parse(await (await app.request("/api/scheduler", { headers })).json());
    expect(state.resident).toEqual(["desk/society"]);
    expect(state.signals).toEqual(["backlog:demo:engineer"]);
  });

  it("lists channels with their newest message, and streams board events from the log's end", async () => {
    const app = createApp({ board, version: "t" });
    const before = await board.postMessage(USER, { channel: "demo/general", body: "earlier" });
    const channels = z
      .array(
        z.object({
          ref: z.string(),
          project: z.string().nullable(),
          messages: z.number(),
          lastMessageId: z.string().nullable(),
        }),
      )
      .parse(await (await app.request("/api/channels", { headers })).json());
    expect(channels.map((channel) => channel.ref)).toEqual([
      "general",
      "governance",
      "asks",
      "demo/general",
      "demo/dev",
    ]);
    expect(channels.find((channel) => channel.ref === "demo/general")).toMatchObject({
      project: "demo",
      messages: 1,
      lastMessageId: before.id,
    });

    const response = await app.request("/api/events/stream?since=latest", { headers });
    setTimeout(() => {
      void board.postMessage(USER, { channel: "demo/dev", body: "later" });
    }, 20);
    const [frame] = await readSse(response, 1);
    const event = z
      .object({ type: z.string(), payload: z.object({ channel: z.string() }) })
      .parse(JSON.parse(frame ?? "{}"));
    // Nothing from before the stream opened is replayed.
    expect(event).toMatchObject({ type: "message.posted", payload: { channel: "demo/dev" } });
  });

  it("holds an idle board-event stream on the next append, without reading the log again", async () => {
    const app = createApp({ board, version: "t" });
    const reads = vi.spyOn(board, "readEvents");
    const response = await app.request("/api/events/stream?since=latest", { headers });
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(reads).toHaveBeenCalledTimes(1);

    void board.postMessage(USER, { channel: "demo/dev", body: "woken" });
    const [frame] = await readSse(response, 1);
    expect(z.object({ type: z.string() }).parse(JSON.parse(frame ?? "{}")).type).toBe(
      "message.posted",
    );
    reads.mockRestore();
  });

  it("pings an idle board-event stream, so a dead connection is found by a write", async () => {
    const app = createApp({ board, version: "t", eventStreamPingMs: 20 });
    const response = await app.request("/api/events/stream?since=latest", { headers });
    const reader = response.body?.getReader();
    if (reader === undefined) {
      throw new Error("no body");
    }
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("event: ping")) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      text += decoder.decode(value, { stream: true });
    }
    await reader.cancel();
    expect(text).toContain("event: ping");
  });

  it("ends a board-event stream's handler once a HEAD for it is answered", async () => {
    const app = createApp({ board, version: "t", eventStreamPingMs: 20 });
    const listen = board.onEventAppended.bind(board);
    let listening = 0;
    const listens = vi.spyOn(board, "onEventAppended").mockImplementation((listener) => {
      const stop = listen(listener);
      listening += 1;
      return () => {
        listening -= 1;
        stop();
      };
    });
    const response = await app.request("/api/events/stream?since=latest", {
      method: "HEAD",
      headers,
    });
    expect(response.status).toBe(200);
    expect(listens).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(listening).toBe(0));
    listens.mockRestore();
  });

  it("reads the log past an event of a type this board doesn't know, as a page and as a stream", async () => {
    const app = createApp({ board, version: "t" });
    const since = (await board.latestEventId()) ?? "";
    await board.postMessage(USER, { channel: "demo/general", body: "before" });
    const last = (await board.latestEventId()) ?? "";
    // A newer board's event, in the millisecond of the post, before the next one's.
    const newer = {
      id: `${last.slice(0, 10)}${"Z".repeat(16)}`,
      ts: new Date().toISOString(),
      type: "garden.watered",
      actor: "user",
      payload: {},
    };
    const log = path.join(dir, "events", "log.jsonl");
    await appendFile(log, `${JSON.stringify(newer)}\n`, "utf8");
    await new Promise((resolve) => setTimeout(resolve, 2));
    await board.postMessage(USER, { channel: "demo/dev", body: "after" });
    const lines = (await readFile(log, "utf8")).trimEnd().split("\n");
    const known = lines
      .slice(lines.findIndex((line) => line.includes(since)) + 1)
      .filter((line) => !line.includes(newer.id))
      .map((line): unknown => JSON.parse(line));
    expect(known).toHaveLength(2);

    const page = await app.request(`/api/events?since=${since}`, { headers });
    expect(page.status).toBe(200);
    expect(await page.json()).toEqual(known);
    const stream = await app.request(`/api/events/stream?since=${since}`, { headers });
    const frames = await readSse(stream, 2);
    expect(frames.map((frame): unknown => JSON.parse(frame))).toEqual(known);
  });

  it("still answers a malformed event of a type it knows with a 400", async () => {
    const app = createApp({ board, version: "t" });
    const since = (await board.latestEventId()) ?? "";
    const unpaid = {
      id: `${since.slice(0, 10)}${"Z".repeat(16)}`,
      ts: new Date().toISOString(),
      type: "message.posted",
      actor: "user",
    };
    await appendFile(path.join(dir, "events", "log.jsonl"), `${JSON.stringify(unpaid)}\n`, "utf8");
    const page = await app.request(`/api/events?since=${since}`, { headers });
    expect(page.status).toBe(400);
  });

  it("replays and streams live turn events", async () => {
    const turns = new TurnHub(10);
    const app = createApp({ board, version: "t", turns });
    turns.push("eng-1", "demo", { type: "text", delta: "hello" });
    turns.push("eng-1", "demo", { type: "tool_call", name: "Bash", input: { command: "ls" } });

    const recent = z.object({
      lastSeq: z.number(),
      events: z.array(z.object({ seq: z.number(), agent: z.string() })),
    });
    const page = recent.parse(await (await app.request("/api/turns/recent", { headers })).json());
    expect(page.lastSeq).toBe(2);
    expect(page.events.map((e) => e.seq)).toEqual([1, 2]);
    expect(
      recent.parse(await (await app.request("/api/turns/recent?since=1", { headers })).json())
        .events,
    ).toHaveLength(1);

    const response = await app.request("/api/turns/stream?since=0", { headers });
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    setTimeout(
      () => turns.push("eng-1", "demo", { type: "tool_result", name: "Bash", ok: true }),
      20,
    );
    const frames = await readSse(response, 3);
    expect(
      frames.map((frame) => z.object({ seq: z.number() }).parse(JSON.parse(frame)).seq),
    ).toEqual([1, 2, 3]);
  });

  it("serves the built interface, with its own routes loading the page and nothing outside it", async () => {
    const web = path.join(dir, "web");
    await mkdir(path.join(web, "assets"), { recursive: true });
    await writeFile(path.join(web, "index.html"), "<html>sky</html>", "utf8");
    await writeFile(
      path.join(web, "assets", "app-1a2b.js"),
      "console.log(1);\n".repeat(200),
      "utf8",
    );
    await writeFile(path.join(web, "favicon.svg"), "<svg/>", "utf8");
    // A sibling whose name starts with the build directory's must stay out of reach.
    await mkdir(path.join(dir, "web-secret"));
    await writeFile(path.join(dir, "web-secret", "token"), "secret", "utf8");
    const app = createApp({ board, version: "t", webDir: web });

    const asset = await app.request("/assets/app-1a2b.js");
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toContain("javascript");
    expect(asset.headers.get("cache-control")).toContain("immutable");
    const zipped = await app.request("/assets/app-1a2b.js", {
      headers: { "accept-encoding": "gzip, deflate, br" },
    });
    expect(zipped.headers.get("content-encoding")).toBe("gzip");
    const unzipped = zipped.body?.pipeThrough(new DecompressionStream("gzip"));
    expect(await new Response(unzipped).text()).toContain("console.log(1);");
    const icon = await app.request("/favicon.svg");
    expect(icon.headers.get("content-type")).toBe("image/svg+xml");
    expect(icon.headers.get("cache-control")).toBe("no-cache");

    // `/metrics` is the interface's metrics view here; Prometheus's counters have a port of their own.
    for (const route of ["/", "/task/01M3Q2AAAAAAAAAAAAAAAAAAA1", "/c/lab/general", "/metrics"]) {
      const page = await app.request(route);
      expect(page.status).toBe(200);
      expect(await page.text()).toBe("<html>sky</html>");
    }

    for (const escape of [
      "/../web-secret/token",
      "/%2e%2e/web-secret/token",
      "/..%2fweb-secret/token",
    ]) {
      expect(await (await app.request(escape)).text()).not.toContain("secret");
    }
    expect((await app.request("/%E0%A4%A")).status).toBe(200);

    // A chunk a rebuild removed is missing, not the page.
    expect((await app.request("/assets/app-old.js")).status).toBe(404);

    const unknown = await app.request("/api/nothing-here", { headers });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ error: "NOT_FOUND" });
    expect((await app.request("/api/me")).status).toBe(401);
    expect((await app.request("/health")).status).toBe(200);
  });

  it("serves the society's metrics for a window, and refuses a window it does not know", async () => {
    const app = createApp({ board, version: "t" });
    const week = await app.request("/api/metrics", { headers });
    expect(week.status).toBe(200);
    expect(await week.json()).toMatchObject({
      window: "7d",
      idle: { turns: 0, idle: 0, unknown: 0 },
      sentBack: { finished: 0 },
      latency: { medianMs: null },
      blocked: [],
    });
    expect((await app.request("/api/metrics?window=all", { headers })).status).toBe(200);
    expect((await app.request("/api/metrics?window=year", { headers })).status).toBe(400);
  });

  it("sums each citizen's tokens over a window as its turn history counts them, and nothing more", async () => {
    const app = createApp({ board, version: "t" });
    await board.addAgent(USER, { name: "eng-2", role: "engineer", cli: "codex", memberships: [] });
    const turn = {
      project: "demo",
      runner: "server",
      session: "s",
      trigger: { kind: "mention" as const, from: "user", fromUser: true, reason: "asked" },
      startedAt: new Date().toISOString(),
      endedAt: null,
      exitReason: "completed" as const,
      status: null,
      error: null,
      costUsd: 0,
      toolCalls: 0,
      model: null,
    };
    for (const [agent, cli, usage, exitReason] of [
      ["eng-1", "claude", counted(12, 340, 151_000, 2_400), "completed"],
      ["eng-1", "claude", counted(3, 90, 48_000, 0), "error"],
      // Ended by the server when its runner went away, so it never reported its tokens.
      ["eng-1", "claude", null, "error"],
      ["eng-2", "codex", counted(9_000, 1_200, 30_000, 0), "completed"],
    ] as const) {
      const begun = await board.beginTurn({ ...turn, agent, cli, usage: null });
      await board.finishTurn({ ...begun, usage, exitReason });
    }

    const day = TokenUseSchema.parse(await (await app.request("/api/tokens", { headers })).json());
    expect(day.window).toBe("24h");
    // The same turns, and the same sums, as each citizen's history lists them.
    for (const agent of ["eng-1", "eng-2"]) {
      const history = TurnHistoryEntrySchema.array().parse(
        await (await app.request(`/api/agents/${agent}/turns?limit=50`, { headers })).json(),
      );
      const usages = history.flatMap((entry) => (entry.usage === undefined ? [] : [entry.usage]));
      expect(day.citizens.find((row) => row.agent === agent)).toEqual({
        agent,
        turns: history.length,
        withUsage: usages.length,
        usage: usages.reduce<Usage | null>(
          (sum, each) => (sum === null ? each : addUsage(sum, each)),
          null,
        ),
      });
    }
    expect(day.citizens.find((row) => row.agent === "eng-1")).toMatchObject({
      turns: 3,
      withUsage: 2,
      usage: counted(15, 430, 199_000, 2_400),
    });
    // Names and counts only: no summary, error, model, project, or thread of any turn.
    const raw = z
      .record(z.string(), z.unknown())
      .parse(await (await app.request("/api/tokens?window=7d", { headers })).json());
    expect(Object.keys(raw)).toEqual(["window", "since", "until", "citizens"]);
    for (const row of z.array(z.record(z.string(), z.unknown())).parse(raw["citizens"])) {
      expect(Object.keys(row)).toEqual(["agent", "turns", "withUsage", "usage"]);
    }
    expect((await app.request("/api/tokens?window=all", { headers })).status).toBe(200);
    expect((await app.request("/api/tokens?window=year", { headers })).status).toBe(400);
    expect((await app.request("/api/tokens")).status).toBe(401);
  });

  it("says the interface is not built when its directory has no page", async () => {
    const app = createApp({ board, version: "t", webDir: path.join(dir, "missing") });
    const page = await app.request("/");
    expect(page.status).toBe(404);
    expect(await page.text()).toContain("pnpm build:web");
  });
});
