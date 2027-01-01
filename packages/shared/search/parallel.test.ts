import { afterEach, describe, expect, it, vi } from "vitest";
import { allTools } from "../index.js";
import { loadIntegrations, parseIntegrations } from "../integrations.js";
import { toolInputSchema } from "../schema.js";

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const version = "2025-06-18";
const item = { title: "仕様", url: "https://example.org/doc", excerpts: ["本文"] };
const result = { structuredContent: { results: [item] }, content: [] };
const reply = (id: number, result: unknown) => ({ jsonrpc: "2.0", id, result });
const init = (session = true) => Response.json(reply(1, {
  protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" },
}), { headers: session ? { "Mcp-Session-Id": "fixture" } : {} });

function stub(response: Response, session = true) {
  const send = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(init(session))
    .mockResolvedValueOnce(new Response(null, { status: 202 }))
    .mockResolvedValueOnce(response)
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", send);
  return send;
}

async function search(query = "公開資料", signal?: AbortSignal) {
  const { tools } = await loadIntegrations(["parallel"]);
  return tools[0].execute({} as never, { query }, signal);
}

describe("optional Parallel search", () => {
  it("adds just one read when selected, coexists with Perplexity and makes no discovery requests", async () => {
    const send = vi.fn();
    vi.stubGlobal("fetch", send);
    const names = parseIntegrations(" parallel,parallel ");
    const { tools } = await loadIntegrations(names);
    expect(tools.map(t => t.name)).toEqual(["parallelWebSearch"]);
    expect(tools[0].capabilities?.effect).toBe("read");
    expect(toolInputSchema(tools[0].parameters)).toMatchObject({ required: ["query"], additionalProperties: false });
    const config = { perplexityApiKey: "fixture" };
    const original = (await allTools(config)).map(t => t.name);
    expect(original).toContain("askPerplexitySearch");
    expect(original).not.toContain("parallelWebSearch");
    expect((await allTools({ ...config, additionalTools: tools })).map(t => t.name)).toEqual([...original, "parallelWebSearch"]);
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects extra context and common identifiers before initialization", async () => {
    vi.stubEnv("PERPLEXITY_API_KEY", "fixture-secret");
    const send = vi.fn();
    vi.stubGlobal("fetch", send);
    const { tools } = await loadIntegrations(["parallel"]);
    for (const query of [" ", "a ".repeat(160), "0x" + "b".repeat(40), "tx 0x" + "1".repeat(64),
      "1".repeat(44), "user.eth", "a@example.org", "fixture-secret", "Bearer abc", "https://private.example"]) {
      await expect(search(query)).rejects.toThrow();
    }
    for (const key of ["account", "wallet", "history", "transaction", "chainId", "domains"]) {
      await expect(tools[0].execute({} as never, { query: "news", [key]: "private" })).rejects.toThrow();
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("sends only explicit terms, returns bounded citations and closes the session even when DELETE fails", async () => {
    vi.stubEnv("PERPLEXITY_API_KEY", "fixture-secret");
    const results = [
      { ...item, url: "javascript:alert(1)" }, { ...item, url: "https://user:pass@example.org" },
      { ...item, title: "t".repeat(500), excerpts: ["x".repeat(1000)] }, ...Array(6).fill(item),
    ];
    const send = stub(Response.json(reply(2, { content: [{ type: "text", text: JSON.stringify({ results }) }] })));
    const { sources } = await search(" 公開資料 ");
    expect(sources).toHaveLength(5);
    expect(sources[0]).toEqual({ title: "t".repeat(200), url: item.url, excerpt: "x".repeat(800) });
    expect(sources[1]).toEqual({ title: item.title, url: item.url, excerpt: "本文" });
    expect(send).toHaveBeenCalledTimes(4);
    const requests = send.mock.calls.map(([url, options], i) => {
      expect(url).toBe("https://mcp.parallel.ai/mcp?tools=web_search");
      expect(options).toMatchObject({ credentials: "omit", redirect: "error" });
      const headers = new Headers(options.headers);
      expect(headers.get("user-agent")).toMatch(/^Agentek\/\d+\.\d+\.\d+$/);
      expect(headers.get("mcp-protocol-version")).toBe(i ? version : null);
      expect(headers.get("mcp-session-id")).toBe(i ? "fixture" : null);
      expect(headers.has("authorization") || headers.has("cookie")).toBe(false);
      return options.method === "DELETE" ? { method: "DELETE" } : JSON.parse(String(options.body));
    });
    expect(requests.map(r => r.method)).toEqual(["initialize", "notifications/initialized", "tools/call", "DELETE"]);
    expect(requests[2].params).toEqual({ name: "web_search", arguments: { objective: "公開資料", search_queries: ["公開資料"] } });
    expect(JSON.stringify(requests)).not.toContain("fixture-secret");
  });

  it("matches split SSE replies before EOF and uses the negotiated version without a session", async () => {
    const cancel = vi.fn();
    const bytes = new TextEncoder().encode([
      { jsonrpc: "2.0", method: "notifications/message" },
      { jsonrpc: "2.0", id: 2, method: "ping" }, reply(9, {}), reply(2, result),
    ].map(value => "event: message\r\ndata: " + JSON.stringify(value) + "\r\n\r\n").join(""));
    const body = new ReadableStream({ start(c) { for (const b of bytes) c.enqueue(Uint8Array.of(b)); }, cancel });
    const send = stub(new Response(body, { headers: { "Content-Type": "text/event-stream" } }), false);
    await expect(search("a")).resolves.toMatchObject({ sources: [{ excerpt: "本文" }] });
    expect(send).toHaveBeenCalledTimes(3);
    for (const [, options] of send.mock.calls.slice(1)) {
      expect(new Headers(options.headers).get("mcp-protocol-version")).toBe(version);
    }
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each([
    () => Response.json(reply(3, result)),
    () => Response.json({ jsonrpc: "2.0", id: 2, error: { message: "private diagnostic" } }),
    () => Response.json(reply(2, { ...result, isError: true })),
    () => Response.json(reply(2, { content: [{ type: "text", text: "private diagnostic" }] })),
    () => Response.json(reply(2, { structuredContent: { results: [{}] } })),
    () => Response.json(reply(2, { ...result, padding: "a".repeat(524288) })),
    () => new Response("data: broken\n\n", { headers: { "Content-Type": "text/event-stream" } }),
    () => new Response(null, { status: 307 }),
  ])("fails closed on invalid reply %# without returning provider diagnostics", async make => {
    const send = stub(make());
    await expect(search()).rejects.toThrow(/^Parallel search failed$/);
    expect(send).toHaveBeenCalledTimes(4);
    expect(send.mock.calls[3][1].method).toBe("DELETE");
  });

  it("releases a session even when the server negotiates an unsupported protocol", async () => {
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(reply(1, { protocolVersion: "unsupported" }), {
        headers: { "Mcp-Session-Id": "fixture" },
      }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", send);
    await expect(search()).rejects.toThrow(/^Parallel search failed$/);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][1].method).toBe("DELETE");
  });

  it("preserves a valid empty result and never invents a source", async () => {
    stub(Response.json(reply(2, { structuredContent: { results: [] } })), false);
    await expect(search()).resolves.toEqual({ sources: [] });
  });

  it("reports a rate limit without retrying or falling back", async () => {
    const send = stub(new Response("diagnostic", { status: 429, headers: { "Retry-After": "30" } }));
    await expect(search()).resolves.toEqual({ error: "Parallel search rate limit reached", retryAfterSeconds: 30 });
    expect(send).toHaveBeenCalledTimes(4);
  });

  it("cancels a stalled stream and cleans up with a fresh signal", async () => {
    const controller = new AbortController();
    const cancel = vi.fn();
    const stream = new ReadableStream({ cancel });
    const send = stub(new Response(stream, { headers: { "Content-Type": "text/event-stream" } }));
    const pending = search("test", controller.signal);
    await vi.waitFor(() => expect(stream.locked).toBe(true));
    controller.abort();
    await expect(pending).rejects.toThrow(/cancelled/);
    expect(cancel).toHaveBeenCalledOnce();
    expect(send.mock.calls[3][1].method).toBe("DELETE");
    expect(send.mock.calls[3][1].signal.aborted).toBe(false);
    await expect(search("test", controller.signal)).rejects.toThrow(/cancelled/);
    expect(send).toHaveBeenCalledTimes(4);
  });
});
