import { createDeadline, readBoundedJSON, withAbort } from "../utils/fetch.js";

// The CLI and @agentek/tools do not depend on the MCP server's SDK. Keep this
// single-use client in the optional Node integration, with no auth or discovery.
const endpoint = "https://mcp.parallel.ai/mcp?tools=web_search";
const clientInfo = { name: "Agentek", version: "0.1.26" };
const versions = ["2025-11-25", "2025-06-18", "2025-03-26"];
const maxBytes = 512 * 1024;

export class RateLimited extends Error {
  constructor(readonly retryAfterSeconds?: number) { super("Parallel search rate limit reached"); }
}

function retryDelay(value: string | null) {
  if (!value) return;
  const seconds = /^\d+$/.test(value) ? Number(value)
    : Math.ceil((Date.parse(value) - Date.now()) / 1000);
  if (Number.isSafeInteger(seconds) && seconds >= 0) return seconds;
}

function rpcResult(message: any, id: number): unknown {
  // Server requests have their own ID space and can collide with our IDs.
  if (message?.jsonrpc !== "2.0" || message.id !== id || "method" in message) return;
  if ("error" in message || !message.result || typeof message.result !== "object") throw new Error();
  return message.result;
}

async function readReply(response: Response, id: number, signal: AbortSignal) {
  const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (type === "application/json") {
    const result = rpcResult(await readBoundedJSON(response, maxBytes, signal), id);
    if (!result) throw new Error();
    return result;
  }
  if (type !== "text/event-stream" || !response.body) throw new Error();

  // Process complete SSE lines, including CRLF and UTF-8 split across chunks.
  // Return immediately on our response, even if the server keeps streaming.
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0, line = "", event = "", afterCR = false;
  let data: string[] = [];
  try {
    while (true) {
      const { done, value } = await withAbort(reader.read(), signal);
      if (done || (bytes += value.byteLength) > maxBytes) throw new Error();
      for (const char of decoder.decode(value, { stream: true })) {
        const skip = afterCR && char === "\n";
        afterCR = char === "\r";
        if (skip) continue;
        if (!afterCR && char !== "\n") { line += char; continue; }
        if (!line) {
          if ((!event || event === "message") && data.length && data.join("").trim()) {
            const result = rpcResult(JSON.parse(data.join("\n")), id);
            if (result) return result;
          }
          data = [];
          event = "";
        } else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
        else if (line.startsWith("event:")) event = line.slice(6).trim();
        line = "";
      }
    }
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function webSearch(query: string, parent?: AbortSignal): Promise<unknown> {
  const deadline = createDeadline(parent ?? new AbortController().signal, 20_000);
  const headers = new Headers({
    "User-Agent": `${clientInfo.name}/${clientInfo.version}`,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  });

  async function request(signal: AbortSignal, method?: string, params?: object, id?: number) {
    signal.throwIfAborted();
    const pending = fetch(endpoint, {
      method: method ? "POST" : "DELETE", headers: new Headers(headers),
      credentials: "omit", redirect: "error", signal,
      body: method ? JSON.stringify({ jsonrpc: "2.0", id, method, params }) : undefined,
    });
    void pending.then(late => {
      if (signal.aborted) void late.body?.cancel().catch(() => undefined);
    }).catch(() => undefined);
    const response = await withAbort(pending, signal);
    try {
      if (method === "initialize") {
        const session = response.headers.get("Mcp-Session-Id");
        if (session) headers.set("Mcp-Session-Id", session);
      }
      if (response.status === 429) throw new RateLimited(retryDelay(response.headers.get("Retry-After")));
      if (!response.ok) throw new Error();
      if (id !== undefined) return await readReply(response, id, signal);
      if (method && response.status !== 202) throw new Error();
    } finally {
      if (!response.bodyUsed) void response.body?.cancel().catch(() => undefined);
    }
  }

  try {
    const init = await request(deadline.signal, "initialize", {
      protocolVersion: versions[0], capabilities: {}, clientInfo,
    }, 1) as { protocolVersion: string };
    if (!versions.includes(init.protocolVersion)) throw new Error();
    headers.set("MCP-Protocol-Version", init.protocolVersion);
    await request(deadline.signal, "notifications/initialized");
    return await request(deadline.signal, "tools/call", {
      name: "web_search", arguments: { objective: query, search_queries: [query] },
    }, 2);
  } catch (error) {
    if (error instanceof RateLimited) throw error;
    throw new Error(deadline.signal.aborted ? "Parallel search cancelled or timed out" : "Parallel search failed");
  } finally {
    deadline.dispose();
    if (headers.has("Mcp-Session-Id")) {
      // A cancelled search must still release its session. Never mask its result.
      await request(AbortSignal.timeout(1500)).catch(() => undefined);
    }
  }
}
