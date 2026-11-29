import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readAppHtml, resolveAppHtmlPath } from "../../src/server/mcp/resource-provider";
import { MAX_HTML_BYTES } from "../../src/shared/index";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("resolveAppHtmlPath", () => {
  it("resolves AGY_VITALS_APP_HTML override -> dist/ui/app.html -> dist/ui/index.html in priority order", async () => {
    const rootDir = await makeTempDir("agy-vitals-res-");
    const uiDir = path.join(rootDir, "dist", "ui");
    await fs.mkdir(uiDir, { recursive: true });

    const indexHtml = path.join(uiDir, "index.html");
    const appHtml = path.join(uiDir, "app.html");
    const overrideHtml = path.join(rootDir, "override.html");

    await fs.writeFile(indexHtml, "<html>index</html>", "utf8");
    expect(resolveAppHtmlPath({ pluginRoot: rootDir })).toBe(indexHtml);

    await fs.writeFile(appHtml, "<html>app</html>", "utf8");
    expect(resolveAppHtmlPath({ pluginRoot: rootDir })).toBe(appHtml);

    await fs.writeFile(overrideHtml, "<html>override</html>", "utf8");
    expect(resolveAppHtmlPath({ pluginRoot: rootDir, appHtmlOverride: overrideHtml })).toBe(
      overrideHtml,
    );
  });

  it("throws a redacted error when no HTML candidate exists", async () => {
    const rootDir = await makeTempDir("agy-vitals-missing-");
    const fakeUserRoot = path.join(rootDir, "Users", "PrivateUser", "plugin");
    expect(() => resolveAppHtmlPath({ pluginRoot: fakeUserRoot })).toThrowError(
      /MCP App HTML bundle not found/,
    );
  });
});

describe("readAppHtml", () => {
  it("reads non-empty HTML under 10 MiB and rejects empty or oversized files", async () => {
    const rootDir = await makeTempDir("agy-vitals-html-");
    const validFile = path.join(rootDir, "app.html");
    const emptyFile = path.join(rootDir, "empty.html");
    const oversizedFile = path.join(rootDir, "oversized.html");

    await fs.writeFile(validFile, "<!doctype html><html><body>OK</body></html>", "utf8");
    await expect(readAppHtml(validFile)).resolves.toContain("<body>OK</body>");

    await fs.writeFile(emptyFile, "", "utf8");
    await expect(readAppHtml(emptyFile)).rejects.toThrowError(/empty/i);

    await fs.writeFile(oversizedFile, Buffer.alloc(MAX_HTML_BYTES + 1, 0x61));
    await expect(readAppHtml(oversizedFile)).rejects.toThrowError(/exceeds/i);
  });
});
