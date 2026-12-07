import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { parseServerCliArgs } from "./cli";
import { createVitalsServer } from "./mcp/create-server";
import { isBrokenPipeError, isStderrBroken, markStderrBroken, safeLogStderr } from "./safe-stderr";

const QUIET_DISCONNECT_SIGNALS = new Set([
  "transport-close",
  "stdin-end",
  "stdin-close",
  "stdin-error",
  "stdout-epipe",
  "broken-pipe",
  "transport-error",
]);

function isQuietDisconnectSignal(signal: string): boolean {
  return QUIET_DISCONNECT_SIGNALS.has(signal);
}

async function main(): Promise<void> {
  const config = parseServerCliArgs(process.argv.slice(2), process.env);
  const server = createVitalsServer(config);
  const transport = new StdioServerTransport();

  let closing = false;
  let handlingFatal = false;

  const shutdown = async (signal: string, exitCode = 0): Promise<void> => {
    if (closing) {
      return;
    }
    closing = true;
    if (!isQuietDisconnectSignal(signal) && !isStderrBroken()) {
      safeLogStderr(`Received ${signal}, shutting down stdio MCP server`);
    }

    const watchdog = setTimeout(() => {
      process.exit(exitCode);
    }, 2_000);
    watchdog.unref();

    try {
      await server.close();
    } catch (error: unknown) {
      if (!isStderrBroken() && !isQuietDisconnectSignal(signal)) {
        safeLogStderr("Error while closing MCP server", error);
      }
    } finally {
      clearTimeout(watchdog);
    }

    process.exit(exitCode);
  };

  process.stderr.on("error", () => {
    markStderrBroken();
  });

  process.stdout.on("error", (error: unknown) => {
    if (isBrokenPipeError(error)) {
      markStderrBroken();
      void shutdown("stdout-epipe", 0);
      return;
    }
    void shutdown("stdout-error", 1);
  });

  process.stdin.on("error", (error: unknown) => {
    if (isBrokenPipeError(error)) {
      markStderrBroken();
      void shutdown("stdin-error", 0);
      return;
    }
    if (!closing && !isStderrBroken()) {
      safeLogStderr("Stdin stream error in MCP server", error);
    }
    void shutdown("stdin-error", 1);
  });

  for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK", "SIGHUP"] as const) {
    process.on(signal, () => {
      void shutdown(signal, 0);
    });
  }

  process.stdin.once("end", () => {
    void shutdown("stdin-end", 0);
  });
  process.stdin.once("close", () => {
    void shutdown("stdin-close", 0);
  });

  process.on("uncaughtException", (error: unknown) => {
    if (isBrokenPipeError(error)) {
      markStderrBroken();
      if (!closing) {
        void shutdown("broken-pipe", 0);
      }
      return;
    }
    if (closing || handlingFatal) {
      return;
    }
    handlingFatal = true;
    safeLogStderr("Uncaught exception in MCP server", error);
    void shutdown("uncaughtException", 1);
  });

  process.on("unhandledRejection", (reason: unknown) => {
    if (isBrokenPipeError(reason)) {
      markStderrBroken();
      if (!closing) {
        void shutdown("broken-pipe", 0);
      }
      return;
    }
    if (!closing) {
      safeLogStderr("Unhandled rejection in MCP server", reason);
    }
  });

  transport.onerror = (error: unknown) => {
    if (isBrokenPipeError(error)) {
      markStderrBroken();
      void shutdown("transport-error", 0);
      return;
    }
    if (!closing) {
      safeLogStderr("Stdio transport error", error);
    }
  };
  transport.onclose = () => {
    void shutdown("transport-close", 0);
  };

  await server.connect(transport);
}

void main().catch((error: unknown) => {
  safeLogStderr("Fatal error starting AGY Vitals MCP server", error);
  process.exit(1);
});
