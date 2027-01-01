import { loadIntegrations, parseIntegrations } from "@agentek/tools/integrations";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as z from "zod";
import { type Hex, isHex, zeroAddress } from "viem";
import { createAgentekClient, isNonCancellableTool, TransactionExecutionError, OperationExecutionError, SolanaExecutionError, failedResult, safeErrorMessage, sanitizeToolOutput, TOOL_INPUT_LIMITS, type BaseTool } from "@agentek/tools/client";
import {
  allTools,
  DEFAULT_CHAINS,
  resolveTransports,
  parseRpcUrlsEnv,
} from "@agentek/tools";
import { privateKeyToAccount } from "viem/accounts";

declare const __AGENTEK_VERSION__: string;
const VERSION = __AGENTEK_VERSION__;

/** Timeout for individual tool executions (2 minutes). */
const TOOL_TIMEOUT_MS = 120_000;


/** stderr logging — safe for stdio transport (never touches stdout). */
const log = (msg: string) => console.error(`[agentek-mcp] ${msg}`);

/** Wrap a promise with a timeout. */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

async function main() {
  log("Starting...");

  // ── Environment ──────────────────────────────────────────────────────
  const PRIVATE_KEY = process.env.PRIVATE_KEY;
  const ACCOUNT = process.env.ACCOUNT;
  const SOLANA_PRIVATE_KEY = process.env.SOLANA_PRIVATE_KEY;
  const SOLANA_ACCOUNT = process.env.SOLANA_ACCOUNT;
  const SOLANA_RPC_URL = process.env.SOLANA_RPC_URL;
  const JUPITER_API_KEY = process.env.JUPITER_API_KEY;
  const PERPLEXITY_API_KEY = process.env.PERPLEXITY_API_KEY;
  const ZEROX_API_KEY = process.env.ZEROX_API_KEY;
  const TALLY_API_KEY = process.env.TALLY_API_KEY;
  const COINDESK_API_KEY = process.env.COINDESK_API_KEY;
  const COINMARKETCAL_API_KEY = process.env.COINMARKETCAL_API_KEY;
  const FIREWORKS_API_KEY = process.env.FIREWORKS_API_KEY;
  const PINATA_JWT = process.env.PINATA_JWT;
  const X_BEARER_TOKEN = process.env.X_BEARER_TOKEN;
  const X_API_KEY = process.env.X_API_KEY;
  const X_API_KEY_SECRET = process.env.X_API_KEY_SECRET;
  const X_ACCESS_TOKEN = process.env.X_ACCESS_TOKEN;
  const X_ACCESS_TOKEN_SECRET = process.env.X_ACCESS_TOKEN_SECRET;

  if (PRIVATE_KEY && !isHex(PRIVATE_KEY)) {
    throw new Error("Invalid PRIVATE_KEY format, must be hex");
  }

  // ── Blockchain setup ─────────────────────────────────────────────────
  // Endpoints come from RPC_URLS / RPC_URL_<chainId> / per-chain aliases, and
  // fall back to known-good public ones with a bounded timeout.
  const chains = DEFAULT_CHAINS;
  const transports = resolveTransports(
    chains,
    parseRpcUrlsEnv(process.env.RPC_URLS),
  );
  const account = PRIVATE_KEY
    ? privateKeyToAccount(PRIVATE_KEY as Hex)
    : (ACCOUNT && isHex(ACCOUNT) ? ACCOUNT as Hex : zeroAddress);

  // ── Agentek client ───────────────────────────────────────────────────
  const executionMode = process.env.AGENTEK_EXECUTION_MODE ?? "prepare";
  if (executionMode !== "prepare") {
    log("This stdio server supports prepare mode only. Submission requires an SDK host with independent approval and durable request storage.");
    process.exitCode = 1;
    return;
  }
  const integrations = await loadIntegrations(parseIntegrations(process.env.AGENTEK_INTEGRATIONS), {
    solana: {rpcUrl: SOLANA_RPC_URL, privateKey: SOLANA_PRIVATE_KEY, address: SOLANA_ACCOUNT, jupiterApiKey: JUPITER_API_KEY},
    twitter: {xBearerToken: X_BEARER_TOKEN, xApiKey: X_API_KEY, xApiKeySecret: X_API_KEY_SECRET, xAccessToken: X_ACCESS_TOKEN, xAccessTokenSecret: X_ACCESS_TOKEN_SECRET},
  });
  const agentekClient = createAgentekClient({
    executionMode,
    transports,
    chains,
    accountOrAddress: account,
    solana: integrations.solana,
    tools: await allTools({
      additionalTools: integrations.tools,
      perplexityApiKey: PERPLEXITY_API_KEY,
      zeroxApiKey: ZEROX_API_KEY,
      tallyApiKey: TALLY_API_KEY,
      coindeskApiKey: COINDESK_API_KEY,
      coinMarketCalApiKey: COINMARKETCAL_API_KEY,
      fireworksApiKey: FIREWORKS_API_KEY,
      pinataJWT: PINATA_JWT,
    }),
  });

  const toolsMap = agentekClient.getTools() as Map<string, BaseTool>;
  log(`${toolsMap.size} tools loaded`);

  // ── MCP Server (high-level API) ──────────────────────────────────────
  const server = new McpServer({
    name: "agentek-mcp-server",
    version: VERSION,
  }, {maxToolInputElements: TOOL_INPUT_LIMITS.nodes});

  // Register each agentek tool as an MCP tool.
  // McpServer.registerTool handles:
  //   - Zod → JSON Schema conversion
  //   - Input validation
  //   - Error wrapping (returns isError:true instead of crashing)
  //   - Capability negotiation
  for (const [name, tool] of toolsMap) {
    // Extract the raw Zod shape from the tool's ZodObject for registerTool's inputSchema


    server.registerTool(
      name,
      {
        description: tool.description,
        inputSchema: tool.parameters,
      },
      async (args, extra) => {
        try {
        const execution = agentekClient.execute(name, args, tool.handlesAbort ? { signal: extra.signal } : undefined);
        // A Solana transfer may already be submitted when a wrapper timer
        // fires. Do not return a retryable-looking timeout for irreversible
        // operations; their result carries an explicit confirmationStatus.
        const result = isNonCancellableTool(tool)
          ? await execution
          : await withTimeout(execution, TOOL_TIMEOUT_MS, name);

        const safeResult = sanitizeToolOutput(result, agentekClient);
        const text = typeof safeResult === "object"
          ? JSON.stringify(safeResult, null, 2)
          : String(safeResult);

        return { content: [{ type: "text" as const, text }], isError: failedResult(result) };
        } catch (error) {
          const details = error instanceof OperationExecutionError ? {retryable: false, completed: error.completed, failedIndex: error.failedIndex, transaction: error.transaction}
            : error instanceof TransactionExecutionError || error instanceof SolanaExecutionError ? {retryable: false, execution: error.execution} : {};
          return {content: [{type: "text" as const, text: JSON.stringify(sanitizeToolOutput({error: safeErrorMessage(error), ...details}, agentekClient))}], isError: true};
        }
      },
    );
  }

  log(`${toolsMap.size} tools registered with MCP`);

  // ── Connect stdio transport ──────────────────────────────────────────
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log("Connected on stdio");

  // Graceful shutdown when parent closes stdin
  process.stdin.on("close", async () => {
    log("stdin closed, shutting down");
    await server.close();
    process.exit(0);
  });
}

// ── Global safety nets ───────────────────────────────────────────────────
process.on("uncaughtException", (err) => {
  log(`Uncaught exception: ${safeErrorMessage(err)}`);
});
process.on("unhandledRejection", (reason) => {
  log(`Unhandled rejection: ${safeErrorMessage(reason)}`);
});

main().catch((error) => {
  log(`Fatal: ${safeErrorMessage(error)}`);
  process.exit(1);
});
