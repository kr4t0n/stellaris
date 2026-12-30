import { CliKindSchema } from "@stellaris/shared";
import { describe, expect, it } from "vitest";
import { instructionsHash, renderInstructions, renderOnboardingPreamble } from "./render.js";

const places = { homeDir: "/data/agents/eng-1", boardDir: "/data/board" };

/** An engineer's instructions' input at a channel wait. */
function at(channelPostWaitMs: number) {
  return {
    agentName: "eng-1",
    roleCharter: "# engineer",
    memoryCore: "",
    ...places,
    channelPostWaitMs,
  };
}

/** An engineer's first-turn notes, in a home holding what it wrote of its memory and profile. */
function preamble(memoryWritten: boolean, profileWritten: boolean): string {
  return renderOnboardingPreamble({
    agentName: "eng-1",
    roleSummary: "Builds things.",
    project: "demo",
    worktree: "/tmp/wt",
    memoryWritten,
    profileWritten,
  });
}

describe("config-home rendering", () => {
  it("renders instructions from role and memory, with the onboarding preamble only when asked", () => {
    const base = renderInstructions({
      agentName: "eng-1",
      roleCharter: "# engineer\n\nBuilds things.",
      memoryCore: "",
      ...places,
    });
    expect(base).toContain("## Role");
    expect(base).toContain("(empty)");
    expect(base).toContain("/data/agents/eng-1");
    expect(base).toContain("/data/board");
    expect(base).toContain("## Governance");
    expect(base).toContain('retirement: {"agent", "reason"}');
    expect(base).not.toContain("## First turn");

    const first = renderInstructions({
      agentName: "eng-1",
      roleCharter: "# engineer",
      memoryCore: "- The user prefers small pull requests.",
      ...places,
      onboarding: {
        agentName: "eng-1",
        roleSummary: "Builds things.",
        project: "demo",
        worktree: "/tmp/wt",
        memoryWritten: false,
        profileWritten: false,
      },
    });
    expect(first).toContain("## First turn");
    expect(first).toContain("small pull requests");
    expect(first).not.toContain("You follow its general channel");

    // A newcomer is told of the project's channels it does not follow yet.
    const joined = renderInstructions({
      agentName: "eng-1",
      roleCharter: "# engineer",
      memoryCore: "",
      ...places,
      onboarding: {
        agentName: "eng-1",
        roleSummary: "Builds things.",
        project: "demo",
        worktree: "/tmp/wt",
        otherChannels: ["demo/release-1"],
        memoryWritten: false,
        profileWritten: false,
      },
    });
    expect(joined).toContain(
      "You follow its general channel. It also has #demo/release-1, each a workstream such as a release",
    );
  });

  it("asks a first turn for memory and a profile only while the home holds neither", () => {
    const memory = "Your memory is empty.";
    const profile = "Write profile.md in your home directory";
    const newcomer = preamble(false, false);
    expect(newcomer).toContain("This is your first turn as eng-1.\n");
    expect(newcomer).toContain(memory);
    expect(newcomer).toContain(profile);
    // A citizen that joins a project with a home it wrote elsewhere is told the home carries over.
    const returning = preamble(true, true);
    expect(returning).toContain(
      "This is your first turn here as eng-1. Your home, with your memory and profile, is the one your turns elsewhere use.",
    );
    expect(returning).not.toContain(memory);
    expect(returning).not.toContain(profile);
    // Each request goes with its own file, and the home is said to carry only what it holds.
    const home = "Your home, with your";
    expect(preamble(true, false)).not.toContain(memory);
    expect(preamble(true, false)).toContain(profile);
    expect(preamble(true, false)).toContain(`${home} memory, is the one your turns elsewhere use.`);
    expect(preamble(false, true)).toContain(memory);
    expect(preamble(false, true)).not.toContain(profile);
    expect(preamble(false, true)).toContain(
      `${home} profile, is the one your turns elsewhere use.`,
    );
    // And the rest of the notes stay.
    for (const each of [newcomer, returning]) {
      expect(each).toContain("Your role in one paragraph: Builds things.");
      expect(each).toContain("Read the project's instructions file");
    }
  });

  it("loads the norms in full and the skills as an index of summaries and paths", () => {
    const bare = renderInstructions({
      agentName: "eng-1",
      roleCharter: "# engineer",
      memoryCore: "",
      ...places,
      norms: "",
      skills: [],
    });
    expect(bare).not.toContain("## Society norms");
    expect(bare).toContain("## Skills\n\nNone yet.");
    expect(bare).toContain("done the same way twice is a candidate for the first");

    const full = renderInstructions({
      agentName: "eng-1",
      roleCharter: "# engineer",
      memoryCore: "",
      ...places,
      norms: "- Summaries close threads.",
      skills: [
        {
          name: "uv-setup",
          summary: "Set up a uv project.",
          scope: "own",
          path: "/data/agents/eng-1/skills/uv-setup/SKILL.md",
        },
        {
          name: "release",
          summary: "",
          scope: "society",
          path: "/data/board/society/skills/release/SKILL.md",
        },
      ],
    });
    const norms = full.indexOf("## Society norms");
    expect(norms).toBeGreaterThan(full.indexOf("## Role"));
    expect(norms).toBeLessThan(full.indexOf("## Core memory"));
    expect(full).toContain("- Summaries close threads.");
    expect(full).toContain(
      "- uv-setup (yours): Set up a uv project. File: /data/agents/eng-1/skills/uv-setup/SKILL.md",
    );
    expect(full).toContain(
      "- release (society): no summary. File: /data/board/society/skills/release/SKILL.md",
    );
    expect(full).toContain('skill: {"name", "summary"}: the folder skills/<name>/');
    // A member's charter names every CLI a citizen may be on.
    const member = full.split("\n").find((line) => line.startsWith("  - member: "));
    for (const cli of CliKindSchema.options) {
      expect(member).toContain(`"${cli}"`);
    }
    // The skills CLI writes only under an agent folder, so a citizen installs aside and copies in.
    expect(full).toContain("-a universal --copy -y");
    expect(full).toContain("copy that skill folder to skills/<name>/ in your home");
    // Turns of one citizen may share its home at once, so memory is edited, never rewritten.
    expect(full).toContain("never rewrite one whole from an earlier read");
    expect(full).toContain("write_knowledge");
    // How a codebase behaves goes in its own documents; project knowledge is about the place.
    expect(full).toContain("how a codebase behaves (architecture");
    expect(full).toContain(
      "goes in its AGENTS.md or README, committed on a task's branch like any change to the code, or proposed in the task's thread or the project channel when it is outside the task at hand",
    );
    expect(full).toContain(
      "a durable fact about a project as a place (runners, access, flow, where results live) goes through `write_knowledge`",
    );
    // The project channel wakes only whom a post asks, so a lesson posted there names who acts on it.
    expect(full).toContain(
      "something the whole project should know now, post it to the project channel, mentioning whoever is to act on it, and anything about one task, in the task's thread.",
    );
    // A repeated procedure is a candidate, and a skill only its author uses is not proposed.
    expect(full).toContain("followed twice is a candidate for a skill");
    expect(full).toContain(
      "more than one citizen would use it and nothing in it is tied to one place",
    );
    expect(full).toContain("a skill only you use stays yours");
  });

  it("says who may send a task back, as the board allows, and what everyone else does", () => {
    const text = renderInstructions({
      agentName: "eng-1",
      roleCharter: "# engineer",
      memoryCore: "",
      ...places,
    });
    expect(text).toContain(
      "the holder of the current stage sends the task back to an earlier stage with update_task, and so may the user, the steward, and the concierge; anyone else asks the concierge in the task's thread, with a mention.",
    );
  });

  it("says whom a post in a task's thread wakes, as the heartbeat counts it", () => {
    const text = renderInstructions({
      agentName: "eng-1",
      roleCharter: "# engineer",
      memoryCore: "",
      ...places,
    });
    expect(text).toContain(
      "In a task's thread, only the current stage's holder, or while nobody holds it whoever may take it, wakes for your post, and a post that asks the user also wakes the task's creator; mention anyone else you need, including the concierge for a plan change, as when the user answered a stage that waits on them, handed you work at a gate you can't take, or asked you to file a task, since the user's post naming you wakes the concierge only when it opens an ask on the asks channel.",
    );
  });

  it("says whom a post at the top of a project's channel wakes, as the heartbeat counts it", () => {
    const text = renderInstructions({
      agentName: "eng-1",
      roleCharter: "# engineer",
      memoryCore: "",
      ...places,
    });
    expect(text).toContain(
      "- A post at the top of a project's channel, general or another, wakes only whoever it mentions; everyone else reads it at their next turn there, at the latest about a day later. So mention whoever must act on it or know it soon.",
    );
  });

  it("names the channel wait the server runs with, and none where every post counts at once", () => {
    expect(renderInstructions(at(6 * 3_600_000))).toContain(
      "- A post at the top of a project's channel, general or another, wakes only whoever it mentions; everyone else reads it at their next turn there, at the latest about 6 hours later. So mention whoever must act on it or know it soon.",
    );
    expect(renderInstructions(at(90 * 60_000))).toContain(
      "everyone else reads it at their next turn there, at the latest about 90 minutes later.",
    );
    // The default, set or left out, renders the same instructions.
    const { channelPostWaitMs: _wait, ...unset } = at(0);
    expect(renderInstructions(at(24 * 3_600_000))).toBe(renderInstructions(unset));
    const old = renderInstructions(at(0));
    expect(old).toContain(
      "- A post at the top of a project's channel, general or another, wakes whoever it mentions, and everyone else who follows the channel at their next heartbeat. So mention whoever must act on it soon.",
    );
    expect(old).not.toContain("at the latest about");
    // A session holding instructions drawn at another wait takes the new ones.
    expect(instructionsHash(at(3_600_000))).not.toBe(instructionsHash(unset));
  });

  it("has a citizen show an image by uploading it and linking its id, never by pasting its bytes", () => {
    const text = renderInstructions({
      agentName: "eng-1",
      roleCharter: "# engineer",
      memoryCore: "",
      ...places,
    });
    expect(text).toContain(
      "call upload_image with its path, and put the markdown it returns in the post, `![what it shows](image:<id>)`",
    );
    expect(text).toContain("Never put an image or any other file into a message as base64");
  });

  it("has a citizen see an image a post shows by opening the file read_image writes for its turn", () => {
    const text = renderInstructions({
      agentName: "eng-1",
      roleCharter: "# engineer",
      memoryCore: "",
      ...places,
    });
    expect(text).toContain(
      "To see an image a post, a brief, or a topic shows as `image:<id>`, call read_image with the id: it returns the path of a file of this turn's own that holds the image, removed when the turn ends, which you open with the tool that shows you an image, Read in Claude Code or view_image in Codex.",
    );
  });

  it("has a citizen keep its stage between checks of its own work, and release it only to hand it on or once its task is blocked", () => {
    const text = renderInstructions({
      agentName: "eng-1",
      roleCharter: "# engineer",
      memoryCore: "",
      ...places,
    });
    expect(text).toContain(
      "Never wait by sleeping or leaving a process running: a turn's board token ends with the turn",
    );
    expect(text).toContain(
      "While you check your own stage's work on a schedule, such as a running job, CI, or a deploy, keep holding the stage: the cron sets when you check, and while it is pending in the task's thread, neither ended nor paused, with its latest fire's turn not failed or a turn of yours there completed since, the board keeps your lease and the heartbeat leaves the stage to it, waking you there only for a post you have not read.",
    );
    expect(text).toContain(
      "Holding a stage is a lease; every turn that touches the task renews it, and so does the board while a cron of yours in the task's thread is pending.",
    );
    expect(text).toContain(
      "Release a stage only to hand it on, or once its task's blocked_by names the tasks it waits on: the stage then wakes nobody until the last of them ends.",
    );
    expect(text).toContain(
      "Any other wait on someone else, such as the user or an outside party, is a stage of its own, not a held stage.",
    );
    expect(text).toContain(
      "names them with update_task blocked_by, and whoever holds its stage then releases it, since the heartbeat still wakes a holder. While any of them is in play, a stage nobody holds wakes nobody, neither when it comes up nor on a heartbeat;",
    );
    expect(text).not.toContain("Never wait by holding a stage");
    expect(text).not.toContain("Release a stage only to hand it on.");
  });

  it("hashes what a session keeps of its instructions: a change counts, the first turn's section does not", () => {
    const input = { agentName: "eng-1", roleCharter: "# engineer", memoryCore: "- one", ...places };
    const onboarding = {
      agentName: "eng-1",
      roleSummary: "Builds things.",
      project: "demo",
      worktree: "/tmp/wt",
      memoryWritten: false,
      profileWritten: false,
    };
    const later = instructionsHash(input);
    expect(later).toMatch(/^[0-9a-f]{64}$/);
    expect(renderInstructions({ ...input, onboarding })).not.toBe(renderInstructions(input));
    expect(instructionsHash({ ...input, onboarding })).toBe(later);
    expect(instructionsHash({ ...input, memoryCore: "- one\n- two" })).not.toBe(later);
    expect(instructionsHash({ ...input, norms: "Be kind." })).not.toBe(later);
  });

  it("tells a citizen when a change to its instructions reaches its conversations, and nothing of a warm session", () => {
    const text = renderInstructions({
      agentName: "eng-1",
      roleCharter: "# engineer",
      memoryCore: "",
      ...places,
    });
    expect(text).toContain(
      "- Report memoryUpdated: true in the status object whenever you changed memory/core.md or a skill. A change to your instructions reaches each of your conversations at its next turn, whose prompt then carries them whole, replacing what that conversation had; a turn already running keeps what it started with.",
    );
    expect(text).not.toContain("so a warm session restarts with the new instructions");
  });
});
