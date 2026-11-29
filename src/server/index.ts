import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { parseServerCliArgs } from "./cli";
import { createVitalsServer } from "./mcp/create-server";

function logStderr(message: string, error?: unknown): void {
  const detail =
    error instanceof Error
      ? `${error.message}${error.stack ? `\n${error.stack}` : ""}`
      : error !== undefined
        ? String(error)
        : "";
  const line =
    detail.length > 0 ? `[agy-vitals] ${message}: ${detail}\n` : `[agy-vitals] ${message}\n`;
  process.stderr.write(line);
}

async function main(): Promise<void> {
  const config = parseServerCliArgs(process.argv.slice(2), process.env);
  const server = createVitalsServer(config);
  const transport = new StdioServerTransport();

  let closing = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (closing) {
      return;
    }
    closing = true;
    logStderr(`Received ${signal}, shutting down stdio MCP server`);
    try {
      await server.close();
    } catch (error: unknown) {
      logStderr("Error while closing MCP server", error);
    }
    process.exit(0);
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
  process.on("uncaughtException", (error) => {
    logStderr("Uncaught exception in MCP server", error);
    process.exitCode = 1;
  });
  process.on("unhandledRejection", (reason) => {
    logStderr("Unhandled rejection in MCP server", reason);
  });

  transport.onerror = (error) => {
    logStderr("Stdio transport error", error);
  };
  transport.onclose = () => {
    void shutdown("transport-close");
  };

  await server.connect(transport);
}

void main().catch((error: unknown) => {
  logStderr("Fatal error starting AGY Vitals MCP server", error);
  process.exit(1);
});
