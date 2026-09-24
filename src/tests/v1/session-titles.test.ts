import { describe, it, expect, beforeEach, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { ClaudeAcpAgent } from "../../v1/acp-agent.js";
import type { AcpClient } from "../../acp-client.js";
import { appendTitleContext, sanitizeTitle } from "../../session-titles.js";
import { Pushable } from "../../utils.js";
import { getSessionInfo } from "@anthropic-ai/claude-agent-sdk";
import {
  mockSessionState,
  successfulResultMessage,
  userEcho,
  wrapQuery,
} from "./session-doubles.js";

vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@anthropic-ai/claude-agent-sdk")>();
  return { ...actual, getSessionInfo: vi.fn() };
});

describe("sanitizeTitle", () => {
  /** The sanitizer before it learned to read only the start of a long text. */
  function fullScanTitle(text: string): string {
    const sanitized = text
      .replace(/[\r\n]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    return sanitized.length <= 256 ? sanitized : sanitized.slice(0, 255) + "…";
  }

  it("gives a long text the same title as a scan of the whole text", () => {
    const texts = [
      "lorem ipsum dolor sit amet\n".repeat(400_000),
      " \n\t".repeat(3000) + "word ".repeat(2000),
      // The cut of the scanned prefix falls inside a run of whitespace.
      "x".repeat(300) + " ".repeat(5000) + "tail",
      // Mostly whitespace: the prefix collapses below a title's length.
      "a ".repeat(100) + " ".repeat(10_000) + "b".repeat(300),
      " ".repeat(10_000) + "short",
      "\u00a0\ufeff".repeat(2100) + "😀".repeat(2000),
      "y".repeat(4095) + "😀".repeat(10),
      "z".repeat(257) + " ".repeat(4096),
      "z".repeat(256) + " ".repeat(4096),
    ];
    for (const text of texts) {
      expect(sanitizeTitle(text)).toBe(fullScanTitle(text));
    }
  });
});

describe("SDK title generation contract", () => {
  // Smoke test for the one undeclared SDK method this feature rests on:
  // `generateSessionTitle` is on the runtime `Query` class but absent from
  // `sdk.d.ts`, so nothing else would catch its removal. Method names survive
  // bundling (only module-scope identifiers get mangled), so an SDK upgrade that
  // renames or drops it fails here instead of silently degrading titles back to
  // raw prompts. Runs unconditionally — it reads the shipped bundle and never
  // spawns the CLI.
  it("SDK still ships generateSessionTitle and its control subtype", async () => {
    const sdkEntry = createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk");
    const bundle = await readFile(sdkEntry, "utf8");
    expect({
      method: bundle.includes("async generateSessionTitle("),
      subtype: bundle.includes('subtype:"generate_session_title"'),
      // A fork's generated title is stored through this one.
      renameMethod: bundle.includes("async renameSession("),
      renameSubtype: bundle.includes('subtype:"rename_session"'),
    }).toEqual({ method: true, subtype: true, renameMethod: true, renameSubtype: true });
  });

  it("keeps only the trailing title context", () => {
    expect(appendTitleContext("abc", "def")).toBe("abcdef");
    expect(appendTitleContext(undefined, "abc")).toBe("abc");
    const overflowed = appendTitleContext("x".repeat(1000), "tail");
    expect(overflowed).toHaveLength(1000);
    expect(overflowed.endsWith("tail")).toBe(true);
  });
});

describe("session titles", () => {
  beforeEach(() => {
    vi.mocked(getSessionInfo).mockReset();
  });

  /** Collect every `session_info_update` an agent pushes. */
  function titleRecorder() {
    const updates: any[] = [];
    const client = {
      sessionUpdate: async (u: any) => {
        if (u.update?.sessionUpdate === "session_info_update") updates.push(u.update);
      },
    } as unknown as AcpClient;
    return { client, titles: () => updates.map((u) => u.title) };
  }

  /** `wrapQuery` plus the undeclared `generateSessionTitle` the real `Query`
   *  exposes, so turn-end takes the generate branch. */
  function wrapTitleQuery(generator: AsyncGenerator<any>, title: string | null) {
    const generateSessionTitle = vi.fn(async (_d: string, _o?: { persist?: boolean }) => title);
    return {
      query: Object.assign(wrapQuery(generator), { generateSessionTitle }),
      generateSessionTitle,
    };
  }

  /** One turn: echo the pushed prompt, succeed, go idle. */
  async function* oneTurn(input: Pushable<any>, turns = 1) {
    const iter = input[Symbol.asyncIterator]();
    for (let i = 0; i < turns; i++) {
      const { value: userMessage } = await iter.next();
      yield userEcho(userMessage);
      yield successfulResultMessage();
      yield { type: "system", subtype: "session_state_changed", state: "idle" };
    }
  }

  function newAgent(client: AcpClient) {
    return new ClaudeAcpAgent(client, { log: () => {}, error: () => {} });
  }

  /** Sends the current title of `test-session` (see `SessionTitles.publishCurrent`). */
  async function publishCurrentSessionInfo(agent: ClaudeAcpAgent) {
    const session = agent.sessions["test-session"]!;
    await session.titles.publishCurrent(session);
  }

  const LONG_PROMPT = "Explain what the add function in hello.py does, in one sentence";

  it("pushes a session_info_update when the SDK generates a title at turn-end", async () => {
    const sessionUpdates: any[] = [];
    const agent = newAgent({
      sessionUpdate: async (u: any) => {
        sessionUpdates.push(u);
      },
    } as unknown as AcpClient);

    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId: "test-session",
      summary: "Fix the flaky title test",
      lastModified: 1_700_000_000_000,
    } as any);

    const input = new Pushable<any>();
    agent.sessions["test-session"] = mockSessionState(
      {
        query: wrapQuery(oneTurn(input)),
        input,
      },
      agent,
    );

    await agent.prompt({ sessionId: "test-session", prompt: [{ type: "text", text: "test" }] });
    await agent.sessions["test-session"]?.consumer;

    const titleUpdate = sessionUpdates.find(
      (u) => u.update?.sessionUpdate === "session_info_update",
    );
    expect(titleUpdate?.update).toEqual({
      sessionUpdate: "session_info_update",
      title: "Fix the flaky title test",
      updatedAt: new Date(1_700_000_000_000).toISOString(),
    });
    expect(getSessionInfo).toHaveBeenCalledWith("test-session", { dir: "/test" });
  });

  it("does not re-push session_info_update when the title is unchanged", async () => {
    const { client, titles } = titleRecorder();
    const agent = newAgent(client);

    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId: "test-session",
      summary: "Stable title",
      lastModified: 1_700_000_000_000,
    } as any);

    const input = new Pushable<any>();
    agent.sessions["test-session"] = mockSessionState(
      {
        query: wrapQuery(oneTurn(input, 2)),
        input,
      },
      agent,
    );

    await agent.prompt({ sessionId: "test-session", prompt: [{ type: "text", text: "one" }] });
    await agent.prompt({ sessionId: "test-session", prompt: [{ type: "text", text: "two" }] });
    await agent.sessions["test-session"]?.consumer;

    expect(titles()).toEqual(["Stable title"]);
  });

  it("sends the current title and updatedAt on request, even when already sent", async () => {
    const updates: any[] = [];
    const agent = newAgent({
      sessionUpdate: async (u: any) => {
        updates.push(u.update);
      },
    } as unknown as AcpClient);
    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId: "test-session",
      summary: "Fix the\nbuild",
      lastModified: 1_700_000_000_000,
    } as any);
    const input = new Pushable<any>();
    agent.sessions["test-session"] = mockSessionState(
      { query: wrapQuery(oneTurn(input)), input },
      agent,
    );

    await publishCurrentSessionInfo(agent);
    await publishCurrentSessionInfo(agent);

    const current = {
      sessionUpdate: "session_info_update",
      title: "Fix the build",
      updatedAt: new Date(1_700_000_000_000).toISOString(),
    };
    expect(updates).toEqual([current, current]);
    expect(getSessionInfo).toHaveBeenCalledWith("test-session", { dir: "/test" });
  });

  it("sends the last published title without updatedAt when the session has no file", async () => {
    const { client, titles } = titleRecorder();
    const agent = newAgent(client);
    const input = new Pushable<any>();
    agent.sessions["test-session"] = mockSessionState(
      { query: wrapQuery(oneTurn(input)), input },
      agent,
    );

    // No file and no title yet: nothing to send.
    vi.mocked(getSessionInfo).mockResolvedValue(undefined);
    await publishCurrentSessionInfo(agent);
    expect(titles()).toEqual([]);

    await agent.sessions["test-session"]!.titles.setExplicitTitle("Renamed", async () => undefined);
    await publishCurrentSessionInfo(agent);
    expect(titles()).toEqual(["Renamed", "Renamed"]);
  });

  it("sends a published title that isn't stored yet instead of the raw first prompt", async () => {
    const { client, titles } = titleRecorder();
    const agent = newAgent(client);
    const input = new Pushable<any>();
    agent.sessions["test-session"] = mockSessionState(
      { query: wrapQuery(oneTurn(input)), input },
      agent,
    );
    await agent.sessions["test-session"]!.titles.setExplicitTitle("Renamed", async () => undefined);

    // The file has no custom title yet, so `summary` is the raw first prompt.
    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId: "test-session",
      summary: "please fix the build",
      lastModified: 1_700_000_000_000,
    } as any);
    await publishCurrentSessionInfo(agent);

    expect(titles()).toEqual(["Renamed", "Renamed"]);
  });

  /** A stream event carrying one chunk of the assistant's answer. */
  function textDelta(text: string) {
    return {
      type: "stream_event",
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      parent_tool_use_id: null,
      uuid: randomUUID(),
      session_id: "test-session",
    };
  }

  /** A promise and the function that resolves it. */
  function deferred<T = void>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => (resolve = r));
    return { promise, resolve };
  }

  it("publishes the generated title while the first turn is still running", async () => {
    const { client, titles } = titleRecorder();
    const agent = newAgent(client);

    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId: "test-session",
      summary: LONG_PROMPT,
      lastModified: 1_700_000_000_000,
    } as any);

    const input = new Pushable<any>();
    const turnMayEnd = deferred();
    async function* longTurn() {
      const { value: userMessage } = await input[Symbol.asyncIterator]().next();
      yield userEcho(userMessage);
      await turnMayEnd.promise;
      yield successfulResultMessage();
      yield { type: "system", subtype: "session_state_changed", state: "idle" };
    }
    const { query, generateSessionTitle } = wrapTitleQuery(longTurn(), "Explain add() in hello.py");
    agent.sessions["test-session"] = mockSessionState({ query, input }, agent);

    let turnEnded = false;
    const turn = agent
      .prompt({ sessionId: "test-session", prompt: [{ type: "text", text: LONG_PROMPT }] })
      .then(() => (turnEnded = true));

    await vi.waitFor(() => {
      expect(titles()).toEqual(["Explain add() in hello.py"]);
    });
    expect(turnEnded).toBe(false);
    expect(generateSessionTitle).toHaveBeenCalledWith(LONG_PROMPT, { persist: true });

    turnMayEnd.resolve();
    await turn;
    await agent.sessions["test-session"]?.consumer;

    expect(generateSessionTitle).toHaveBeenCalledTimes(1);
    expect(titles()).toEqual(["Explain add() in hello.py"]);
  });

  it("does not publish the raw prompt at turn end while the title is being generated", async () => {
    const { client, titles } = titleRecorder();
    const agent = newAgent(client);

    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId: "test-session",
      summary: LONG_PROMPT,
      lastModified: 1_700_000_000_000,
    } as any);

    const input = new Pushable<any>();
    const generated = deferred<string | null>();
    const generateSessionTitle = vi.fn(() => generated.promise);
    const query = Object.assign(wrapQuery(oneTurn(input)), { generateSessionTitle });
    agent.sessions["test-session"] = mockSessionState({ query, input }, agent);

    await agent.prompt({
      sessionId: "test-session",
      prompt: [{ type: "text", text: LONG_PROMPT }],
    });
    await agent.sessions["test-session"]?.consumer;
    expect(titles()).toEqual([]);

    generated.resolve("Explain add() in hello.py");
    await vi.waitFor(() => {
      expect(titles()).toEqual(["Explain add() in hello.py"]);
    });
    expect(generateSessionTitle).toHaveBeenCalledTimes(1);
  });

  it("titles a prompt too short to title from at turn end, from the prompt and the reply", async () => {
    const { client, titles } = titleRecorder();
    const agent = newAgent(client);

    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId: "test-session",
      summary: "hi",
      lastModified: 1_700_000_000_000,
    } as any);

    const input = new Pushable<any>();
    async function* greetingTurn() {
      const { value: userMessage } = await input[Symbol.asyncIterator]().next();
      yield userEcho(userMessage);
      yield textDelta("Hello! What are we working on today?");
      yield successfulResultMessage();
      yield { type: "system", subtype: "session_state_changed", state: "idle" };
    }
    const { query, generateSessionTitle } = wrapTitleQuery(greetingTurn(), "Greeting");
    agent.sessions["test-session"] = mockSessionState({ query, input }, agent);

    await agent.prompt({ sessionId: "test-session", prompt: [{ type: "text", text: "hi" }] });
    await agent.sessions["test-session"]?.consumer;
    await vi.waitFor(() => {
      expect(titles()).toEqual(["Greeting"]);
    });

    expect(generateSessionTitle).toHaveBeenCalledTimes(1);
    expect(generateSessionTitle).toHaveBeenCalledWith("hi\nHello! What are we working on today?", {
      persist: true,
    });
  });

  it("generates a title from the prompt instead of publishing the raw prompt", async () => {
    const { client, titles } = titleRecorder();
    const agent = newAgent(client);

    // What an SDK-driven session really looks like: nothing has written a title,
    // so `summary` is just the opening prompt.
    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId: "test-session",
      summary: LONG_PROMPT,
      lastModified: 1_700_000_000_000,
    } as any);

    const input = new Pushable<any>();
    const { query, generateSessionTitle } = wrapTitleQuery(
      oneTurn(input),
      "Explain add() in hello.py",
    );
    agent.sessions["test-session"] = mockSessionState({ query, input }, agent);

    await agent.prompt({
      sessionId: "test-session",
      prompt: [{ type: "text", text: LONG_PROMPT }],
    });
    await agent.sessions["test-session"]?.consumer;
    await vi.waitFor(() => {
      expect(generateSessionTitle).toHaveBeenCalledTimes(1);
    });

    expect(generateSessionTitle).toHaveBeenCalledWith(LONG_PROMPT, { persist: true });
    // The raw prompt was never published — only the generated title.
    expect(titles()).toEqual(["Explain add() in hello.py"]);
  });

  it("adopts a stored title and never generates over it", async () => {
    const { client, titles } = titleRecorder();
    const agent = newAgent(client);

    // The SDK folds a `/rename` and an earlier generated title into the same
    // field, so a non-empty `customTitle` means hands off.
    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId: "test-session",
      summary: "Renamed by the user",
      customTitle: "Renamed by the user",
      lastModified: 1_700_000_000_000,
    } as any);

    const input = new Pushable<any>();
    const { query, generateSessionTitle } = wrapTitleQuery(oneTurn(input), "Generated instead");
    agent.sessions["test-session"] = mockSessionState({ query, input }, agent);

    await agent.prompt({
      sessionId: "test-session",
      prompt: [{ type: "text", text: LONG_PROMPT }],
    });
    await agent.sessions["test-session"]?.consumer;

    expect(generateSessionTitle).not.toHaveBeenCalled();
    expect(titles()).toEqual(["Renamed by the user"]);
  });

  it("generates once per session, and a later turn can't fall back to the prompt", async () => {
    const { client, titles } = titleRecorder();
    const agent = newAgent(client);

    // `getSessionInfo` never reports the persisted title here, so the
    // once-per-session latch is the only thing holding the second turn back.
    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId: "test-session",
      summary: LONG_PROMPT,
      lastModified: 1_700_000_000_000,
    } as any);

    const input = new Pushable<any>();
    const { query, generateSessionTitle } = wrapTitleQuery(
      oneTurn(input, 2),
      "Explain add() in hello.py",
    );
    agent.sessions["test-session"] = mockSessionState({ query, input }, agent);

    await agent.prompt({
      sessionId: "test-session",
      prompt: [{ type: "text", text: LONG_PROMPT }],
    });
    await vi.waitFor(() => {
      expect(generateSessionTitle).toHaveBeenCalledTimes(1);
    });
    await agent.prompt({
      sessionId: "test-session",
      prompt: [{ type: "text", text: "And what is the capital of France?" }],
    });
    await agent.sessions["test-session"]?.consumer;

    expect(generateSessionTitle).toHaveBeenCalledTimes(1);
    expect(titles()).toEqual(["Explain add() in hello.py"]);
  });

  it("releases the latch when generation yields no title", async () => {
    const { client, titles } = titleRecorder();
    const agent = newAgent(client);

    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId: "test-session",
      summary: LONG_PROMPT,
      lastModified: 1_700_000_000_000,
    } as any);

    const input = new Pushable<any>();
    const { query, generateSessionTitle } = wrapTitleQuery(oneTurn(input, 2), null);
    agent.sessions["test-session"] = mockSessionState({ query, input }, agent);

    await agent.prompt({
      sessionId: "test-session",
      prompt: [{ type: "text", text: LONG_PROMPT }],
    });
    await vi.waitFor(() => {
      expect(generateSessionTitle).toHaveBeenCalledTimes(1);
    });
    await agent.prompt({
      sessionId: "test-session",
      prompt: [{ type: "text", text: "And what is the capital of France?" }],
    });
    await agent.sessions["test-session"]?.consumer;
    // One try per prompt: a turn end does not ask again after its prompt did.
    await vi.waitFor(() => {
      expect(generateSessionTitle).toHaveBeenCalledTimes(2);
    });
    expect(generateSessionTitle).toHaveBeenLastCalledWith("And what is the capital of France?", {
      persist: true,
    });

    // Nothing generated, so the client still gets the summary fallback.
    expect(titles()).toEqual([LONG_PROMPT]);
  });

  it("skips argument-less slash commands and bash openers when building the title context", async () => {
    const { client } = titleRecorder();
    const agent = newAgent(client);

    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId: "test-session",
      summary: "/compact",
      lastModified: 1_700_000_000_000,
    } as any);

    const input = new Pushable<any>();
    const { query, generateSessionTitle } = wrapTitleQuery(oneTurn(input), "Compact the session");
    agent.sessions["test-session"] = mockSessionState({ query, input }, agent);

    await agent.prompt({
      sessionId: "test-session",
      prompt: [{ type: "text", text: "/compact" }],
    });
    await agent.sessions["test-session"]?.consumer;

    expect(generateSessionTitle).not.toHaveBeenCalled();
  });

  it("includes slash-command arguments in the title context", async () => {
    const { client, titles } = titleRecorder();
    const agent = newAgent(client);

    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId: "test-session",
      summary: "/investigate-alert kafka lag on prod-3",
      lastModified: 1_700_000_000_000,
    } as any);

    const input = new Pushable<any>();
    const { query, generateSessionTitle } = wrapTitleQuery(
      oneTurn(input),
      "Investigate Kafka lag alert on prod-3",
    );
    agent.sessions["test-session"] = mockSessionState({ query, input }, agent);

    await agent.prompt({
      sessionId: "test-session",
      prompt: [{ type: "text", text: "/investigate-alert kafka lag on prod-3" }],
    });
    await agent.sessions["test-session"]?.consumer;

    await vi.waitFor(() => {
      expect(generateSessionTitle).toHaveBeenCalledTimes(1);
    });
    expect(generateSessionTitle).toHaveBeenCalledWith(
      expect.stringContaining("/investigate-alert kafka lag on prod-3"),
      { persist: true },
    );
    expect(titles()).toEqual(["Investigate Kafka lag alert on prod-3"]);
  });

  it("publishes the name Claude Code reports, without updatedAt", async () => {
    const updates: any[] = [];
    const agent = newAgent({
      sessionUpdate: async (u: any) => {
        if (u.update?.sessionUpdate === "session_info_update") updates.push(u.update);
      },
    } as unknown as AcpClient);
    // The turn end finds no title: the name comes from its frame.
    vi.mocked(getSessionInfo).mockResolvedValue(undefined);

    // `/rename` as Claude Code runs it: the name before the result, no echo.
    const input = new Pushable<any>();
    async function* rename() {
      await input[Symbol.asyncIterator]().next();
      yield {
        type: "system",
        subtype: "session_title_changed",
        title: "aaa",
        uuid: randomUUID(),
        session_id: "test-session",
        written_at: new Date().toISOString(),
      };
      yield successfulResultMessage();
      yield { type: "system", subtype: "session_state_changed", state: "idle" };
    }
    agent.sessions["test-session"] = mockSessionState({ query: wrapQuery(rename()), input }, agent);

    await agent.prompt({
      sessionId: "test-session",
      prompt: [{ type: "text", text: "/rename aaa" }],
    });

    expect(updates).toEqual([{ sessionUpdate: "session_info_update", title: "aaa" }]);
  });

  // A fork is born with the parent's title, suffixed `(fork)` by the SDK. It
  // lands in the same `customTitle` field a `/rename` uses, so without help
  // turn-end adopts it and this session is never titled after its own subject.
  const INHERITED = "Fix the flaky reader (fork)";

  function forkedSession(agent: ClaudeAcpAgent, session: any, inherited = INHERITED) {
    agent.sessions["test-session"] = session;
    session.titles.markForked(inherited);
    return session;
  }

  it("generates over a title inherited from a fork", async () => {
    const { client, titles } = titleRecorder();
    const agent = newAgent(client);

    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId: "test-session",
      summary: "The parent's opening prompt",
      customTitle: INHERITED,
      lastModified: 1_700_000_000_000,
    } as any);

    const input = new Pushable<any>();
    const { query, generateSessionTitle } = wrapTitleQuery(
      oneTurn(input),
      "Explain add() in hello.py",
    );
    forkedSession(agent, mockSessionState({ query, input }, agent));

    await agent.prompt({
      sessionId: "test-session",
      prompt: [{ type: "text", text: LONG_PROMPT }],
    });
    await agent.sessions["test-session"]?.consumer;
    await vi.waitFor(() => {
      expect(generateSessionTitle).toHaveBeenCalledTimes(1);
    });

    expect(titles()).toEqual(["Explain add() in hello.py"]);
  });

  // The CLI reports the fork's stored name at startup (`session_title_changed`),
  // before or after the fork is marked, depending on when the frame is read.
  it.each(["before", "after"] as const)(
    "generates over an inherited title the CLI reports %s the fork is marked",
    async (order) => {
      const { client, titles } = titleRecorder();
      const agent = newAgent(client);

      vi.mocked(getSessionInfo).mockResolvedValue({
        sessionId: "test-session",
        summary: "The parent's opening prompt",
        customTitle: INHERITED,
        lastModified: 1_700_000_000_000,
      } as any);

      const input = new Pushable<any>();
      const { query, generateSessionTitle } = wrapTitleQuery(
        oneTurn(input),
        "Explain add() in hello.py",
      );
      const session = mockSessionState({ query, input }, agent);
      agent.sessions["test-session"] = session;
      if (order === "before") await session.titles.onCliTitleChanged(INHERITED);
      session.titles.markForked(INHERITED);
      if (order === "after") await session.titles.onCliTitleChanged(INHERITED);

      await agent.prompt({
        sessionId: "test-session",
        prompt: [{ type: "text", text: LONG_PROMPT }],
      });
      await agent.sessions["test-session"]?.consumer;
      await vi.waitFor(() => {
        expect(generateSessionTitle).toHaveBeenCalledTimes(1);
      });

      expect(titles().at(-1)).toBe("Explain add() in hello.py");
    },
  );

  it("generates a fork's title unpersisted and stores it as a rename", async () => {
    const { client, titles } = titleRecorder();
    const agent = newAgent(client);

    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId: "test-session",
      summary: "The parent's opening prompt",
      customTitle: INHERITED,
      lastModified: 1_700_000_000_000,
    } as any);

    const input = new Pushable<any>();
    const { query, generateSessionTitle } = wrapTitleQuery(
      oneTurn(input),
      "Explain add() in hello.py",
    );
    // Like the CLI, the rename replaces the stored custom title.
    const renameSession = vi.fn(async (title: string, _s?: string) => {
      vi.mocked(getSessionInfo).mockResolvedValue({
        sessionId: "test-session",
        summary: "The parent's opening prompt",
        customTitle: title,
        lastModified: 1_700_000_000_001,
      } as any);
    });
    Object.assign(query, { renameSession });
    forkedSession(agent, mockSessionState({ query, input }, agent));

    await agent.prompt({
      sessionId: "test-session",
      prompt: [{ type: "text", text: LONG_PROMPT }],
    });
    await agent.sessions["test-session"]?.consumer;
    await vi.waitFor(() => {
      expect(renameSession).toHaveBeenCalledTimes(1);
    });

    // `persist: true` hands back the title the session already holds, which
    // for a fork is the inherited one, so it must not be used here.
    expect(generateSessionTitle).toHaveBeenCalledWith(expect.any(String), { persist: false });
    // Stored as a custom title, the only kind that outranks the inherited one
    // in `session/list`.
    expect(renameSession).toHaveBeenCalledWith("Explain add() in hello.py", "test-session");
    expect(titles()).toEqual(["Explain add() in hello.py"]);
  });

  it("treats a fork's inherited title coming back from generation as no title", async () => {
    const { client, titles } = titleRecorder();
    const agent = newAgent(client);

    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId: "test-session",
      summary: "The parent's opening prompt",
      customTitle: INHERITED,
      lastModified: 1_700_000_000_000,
    } as any);

    const input = new Pushable<any>();
    const { query, generateSessionTitle } = wrapTitleQuery(oneTurn(input, 2), INHERITED);
    const renameSession = vi.fn(async (_t: string, _s?: string) => {});
    Object.assign(query, { renameSession });
    forkedSession(agent, mockSessionState({ query, input }, agent));

    await agent.prompt({
      sessionId: "test-session",
      prompt: [{ type: "text", text: LONG_PROMPT }],
    });
    await vi.waitFor(() => {
      expect(generateSessionTitle).toHaveBeenCalledTimes(1);
    });
    await agent.prompt({
      sessionId: "test-session",
      prompt: [{ type: "text", text: "And what is the capital of France?" }],
    });
    await agent.sessions["test-session"]?.consumer;
    await vi.waitFor(() => {
      expect(generateSessionTitle).toHaveBeenCalledTimes(2);
    });

    // Not adopted as this session's own, so the latch is released and the
    // next turn asks again.
    expect(renameSession).not.toHaveBeenCalled();
    expect(titles()).toEqual([INHERITED]);
  });

  it("keeps a fork's inherited title when generation is unavailable", async () => {
    const { client, titles } = titleRecorder();
    const agent = newAgent(client);

    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId: "test-session",
      summary: "The parent's opening prompt",
      customTitle: INHERITED,
      lastModified: 1_700_000_000_000,
    } as any);

    const input = new Pushable<any>();
    // No `generateSessionTitle` on this query, as on an older CLI.
    forkedSession(agent, mockSessionState({ query: wrapQuery(oneTurn(input)), input }, agent));

    await agent.prompt({
      sessionId: "test-session",
      prompt: [{ type: "text", text: LONG_PROMPT }],
    });
    await agent.sessions["test-session"]?.consumer;

    // `summary` is the parent's first prompt for a fork, so falling back to it
    // would be worse than the inherited title, not better.
    expect(titles()).toEqual([INHERITED]);
  });

  it("adopts a rename over a fork's inherited title", async () => {
    const { client, titles } = titleRecorder();
    const agent = newAgent(client);

    vi.mocked(getSessionInfo).mockResolvedValue({
      sessionId: "test-session",
      summary: "Renamed by the user",
      customTitle: "Renamed by the user",
      lastModified: 1_700_000_000_000,
    } as any);

    const input = new Pushable<any>();
    const { query, generateSessionTitle } = wrapTitleQuery(oneTurn(input), "Generated instead");
    forkedSession(agent, mockSessionState({ query, input }, agent));

    await agent.prompt({
      sessionId: "test-session",
      prompt: [{ type: "text", text: LONG_PROMPT }],
    });
    await agent.sessions["test-session"]?.consumer;

    // Only the inherited string is titled over: anything else in that field is
    // a title of this session's own.
    expect(generateSessionTitle).not.toHaveBeenCalled();
    expect(titles()).toEqual(["Renamed by the user"]);
  });

  it("stops treating a fork's title as inherited once it has one of its own", async () => {
    const { client, titles } = titleRecorder();
    const agent = newAgent(client);

    vi.mocked(getSessionInfo)
      .mockResolvedValueOnce({
        sessionId: "test-session",
        summary: "The parent's opening prompt",
        customTitle: INHERITED,
        lastModified: 1_700_000_000_000,
      } as any)
      .mockResolvedValue({
        sessionId: "test-session",
        summary: "Renamed later",
        customTitle: "Renamed later",
        lastModified: 1_700_000_000_000,
      } as any);

    const input = new Pushable<any>();
    const { query, generateSessionTitle } = wrapTitleQuery(
      oneTurn(input, 2),
      "Explain add() in hello.py",
    );
    forkedSession(agent, mockSessionState({ query, input }, agent));

    await agent.prompt({
      sessionId: "test-session",
      prompt: [{ type: "text", text: LONG_PROMPT }],
    });
    await vi.waitFor(() => {
      expect(generateSessionTitle).toHaveBeenCalledTimes(1);
    });
    await agent.prompt({
      sessionId: "test-session",
      prompt: [{ type: "text", text: "And what is the capital of France?" }],
    });
    await agent.sessions["test-session"]?.consumer;

    expect(generateSessionTitle).toHaveBeenCalledTimes(1);
    expect(titles()).toEqual(["Explain add() in hello.py", "Renamed later"]);
  });
});
