import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  scanActiveBrainSessions,
  scanSessionCatalog,
} from "../../src/server/telemetry/brain-scanner";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("pinned session loading and scanSessionCatalog", () => {
  it("loads older (>24h) conversations on demand when pinnedIds includes them and lists them in sessionCatalog", async () => {
    const agyRoot = makeTempDir("agy-vitals-catalog-");
    const brainRoot = path.join(agyRoot, "brain");
    const annotationsDir = path.join(agyRoot, "annotations");
    fs.mkdirSync(brainRoot, { recursive: true });
    fs.mkdirSync(annotationsDir, { recursive: true });

    const nowMs = Date.parse("2026-11-30T01:00:00.000Z");
    const sevenDaysAgo = new Date(nowMs - 7 * 24 * 60 * 60 * 1000);
    const tenMinutesAgo = new Date(nowMs - 10 * 60 * 1000);

    // 1. Active recent session
    const activeTr = path.join(
      brainRoot,
      "conv-active",
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    fs.mkdirSync(path.dirname(activeTr), { recursive: true });
    fs.writeFileSync(activeTr, "{}\n", "utf8");
    fs.utimesSync(activeTr, tenMinutesAgo, tenMinutesAgo);
    const activeAnn = path.join(annotationsDir, "conv-active.pbtxt");
    fs.writeFileSync(activeAnn, 'title:"Active Session"\n', "utf8");
    fs.utimesSync(activeAnn, tenMinutesAgo, tenMinutesAgo);

    // 2. Old 7-day session (outside 24h window)
    const oldTr = path.join(
      brainRoot,
      "conv-old-7d",
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    fs.mkdirSync(path.dirname(oldTr), { recursive: true });
    fs.writeFileSync(oldTr, "{}\n", "utf8");
    fs.utimesSync(oldTr, sevenDaysAgo, sevenDaysAgo);
    const oldAnn = path.join(annotationsDir, "conv-old-7d.pbtxt");
    fs.writeFileSync(oldAnn, 'title:"Older Plugin Install"\n', "utf8");
    fs.utimesSync(oldAnn, sevenDaysAgo, sevenDaysAgo);

    // 3. Old subagent without annotation file (should be excluded from catalog)
    const subTr = path.join(
      brainRoot,
      "sub-old-worker",
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    fs.mkdirSync(path.dirname(subTr), { recursive: true });
    fs.writeFileSync(subTr, "{}\n", "utf8");
    fs.utimesSync(subTr, sevenDaysAgo, sevenDaysAgo);

    // Without pinnedIds: only conv-active enters the 24h window
    const normalActive = await scanActiveBrainSessions({ brainRoot, nowMs });
    expect(normalActive.map((c) => c.conversationId)).toEqual(["conv-active"]);

    // With pinnedIds: conv-old-7d is loaded on demand and prioritized first
    const pinnedActive = await scanActiveBrainSessions({
      brainRoot,
      nowMs,
      pinnedIds: new Set(["conv-old-7d"]),
    });
    expect(pinnedActive.map((c) => c.conversationId)).toEqual(["conv-old-7d", "conv-active"]);
    expect(pinnedActive[0]?.isPinned).toBe(true);

    // Session catalog includes both root sessions and omits annotation-less old subagent
    const catalog = await scanSessionCatalog({
      brainRoot,
      activeSessionIds: new Set(["conv-active"]),
    });
    expect(catalog.map((c) => c.conversationId)).toEqual(["conv-active", "conv-old-7d"]);
    expect(catalog[0]).toMatchObject({
      conversationId: "conv-active",
      title: "Active Session",
      inActiveWindow: true,
    });
    expect(catalog[1]).toMatchObject({
      conversationId: "conv-old-7d",
      title: "Older Plugin Install",
      inActiveWindow: false,
    });
  });
});
