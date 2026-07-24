import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
    defaultPiSessionRoots,
    discoverPiSessionFiles,
    parsePiSessionGroups,
    parsePiSessionFile,
} from "../../src/domain/pi-session.mjs";
import { SURFACE_PI } from "../../src/domain/session-ledger.mjs";

function header(overrides = {}) {
    return JSON.stringify({
        type: "session",
        version: 3,
        id: "018e-session",
        timestamp: "2026-06-10T10:00:00.000Z",
        cwd: "/Users/dev/project",
        ...overrides,
    });
}

function copilotTurn({ input = 1000, output = 200, cacheRead = 0, cacheWrite = 0, total = 0.01, model = "gpt-4o", responseModel, ts = 1780000000000 } = {}) {
    return JSON.stringify({
        type: "message",
        id: "a1",
        parentId: null,
        timestamp: new Date(ts).toISOString(),
        message: {
            role: "assistant",
            content: [{ type: "text", text: "should not be retained" }],
            api: "openai-completions",
            provider: "github-copilot",
            model,
            ...(responseModel ? { responseModel } : {}),
            usage: {
                input,
                output,
                cacheRead,
                cacheWrite,
                totalTokens: input + output + cacheRead + cacheWrite,
                cost: { input: total * 0.6, output: total * 0.4, cacheRead: 0, cacheWrite: 0, total },
            },
            stopReason: "stop",
            timestamp: ts,
        },
    });
}

async function tempSessionsRoot() {
    return mkdtemp(join(tmpdir(), "pi-sessions-"));
}

async function writeSession(root, relDir, name, lines) {
    const dir = join(root, relDir);
    await mkdir(dir, { recursive: true });
    const path = join(dir, name);
    await writeFile(path, lines.join("\n") + "\n");
    return path;
}

test("folds only github-copilot usage into a Pi session summary", async () => {
    const root = await tempSessionsRoot();
    const path = await writeSession(root, "--Users-dev-project--", "s1.jsonl", [
        header(),
        JSON.stringify({ type: "message", id: "u", parentId: null, timestamp: "2026-06-10T10:00:01.000Z", message: { role: "user", content: "hi" } }),
        copilotTurn({ input: 1000, output: 200, total: 0.01, ts: Date.UTC(2026, 5, 10, 10, 0, 2) }),
        // non-Copilot turn must be ignored:
        JSON.stringify({ type: "message", id: "b", parentId: "a1", timestamp: "2026-06-10T10:00:03.000Z", message: { role: "assistant", provider: "openai", model: "gpt-5", usage: { input: 9, output: 9, cacheRead: 0, cacheWrite: 0, totalTokens: 18, cost: { total: 5 } } } }),
    ]);
    const file = (await discoverPiSessionFiles({ roots: [root] })).find((f) => f.path === path);
    assert.ok(file, "discovers the session file");

    const summary = await parsePiSessionFile(file);
    assert.equal(summary.surface, SURFACE_PI);
    assert.match(summary.id, /^pi:/);
    // 0.01 USD -> 0.01 * 1e11 nanoAiu; the openai turn (5 USD) is excluded.
    assert.equal(summary.usageNanoAiu, Math.round(0.01 * 100_000_000_000));
    assert.equal(summary.tokenTotals.inputTokens, 1000);
    assert.equal(summary.tokenTotals.outputTokens, 200);
    assert.equal(summary.tokenTotals.requestCount, 1);
    assert.ok(summary.modelMetrics["gpt-4o"], "records the copilot model");
    assert.equal(summary.firstSeenAt, Date.UTC(2026, 5, 10, 10, 0, 2));
});

test("prefers responseModel over configured model", async () => {
    const root = await tempSessionsRoot();
    await writeSession(root, "--Users-dev-project--", "s2.jsonl", [
        header({ id: "018e-s2" }),
        copilotTurn({ model: "gpt-4o", responseModel: "gpt-4o-2024-11-20" }),
    ]);
    const [summary] = await parsePiSessionGroups(await discoverPiSessionFiles({ roots: [root] }));
    assert.ok(summary.modelMetrics["gpt-4o-2024.11.20"] || summary.modelMetrics["gpt-4o-2024-11-20"]);
});

test("accumulates multiple copilot turns", async () => {
    const root = await tempSessionsRoot();
    await writeSession(root, "--Users-dev-project--", "s3.jsonl", [
        header({ id: "018e-s3" }),
        copilotTurn({ input: 100, output: 50, total: 0.02, ts: Date.UTC(2026, 5, 10, 10) }),
        copilotTurn({ input: 300, output: 70, total: 0.03, ts: Date.UTC(2026, 5, 10, 11) }),
    ]);
    const file = (await discoverPiSessionFiles({ roots: [root] }))[0];
    const summary = await parsePiSessionFile(file);
    assert.equal(summary.usageNanoAiu, Math.round(0.05 * 100_000_000_000));
    assert.equal(summary.tokenTotals.inputTokens, 400);
    assert.equal(summary.tokenTotals.requestCount, 2);
    assert.equal(summary.lastSeenAt, Date.UTC(2026, 5, 10, 11));
});

test("discovers nested subagent run session files", async () => {
    const root = await tempSessionsRoot();
    await writeSession(root, "--Users-dev-project--/019df3e7/7b320da7/run-0", "session.jsonl", [
        header({ id: "018e-nested" }),
        copilotTurn({ total: 0.04 }),
    ]);
    const files = await discoverPiSessionFiles({ roots: [root] });
    assert.equal(files.length, 1, "walks nested run-0/session.jsonl");
    const summary = await parsePiSessionFile(files[0]);
    assert.equal(summary.usageNanoAiu, Math.round(0.04 * 100_000_000_000));
});

test("skips sessions with no copilot usage", async () => {
    const root = await tempSessionsRoot();
    await writeSession(root, "--Users-dev-project--", "s4.jsonl", [
        header({ id: "018e-s4" }),
        JSON.stringify({ type: "message", id: "b", parentId: null, timestamp: "2026-06-10T10:00:03.000Z", message: { role: "assistant", provider: "openai", model: "gpt-5", usage: { input: 9, output: 9, cacheRead: 0, cacheWrite: 0, totalTokens: 18, cost: { total: 5 } } } }),
    ]);
    const [file] = await discoverPiSessionFiles({ roots: [root] });
    assert.equal(await parsePiSessionFile(file), undefined);
});

test("tolerates truncated / malformed JSONL lines", async () => {
    const root = await tempSessionsRoot();
    await writeSession(root, "--Users-dev-project--", "s5.jsonl", [
        header({ id: "018e-s5" }),
        "{ this is not valid json",
        copilotTurn({ total: 0.01 }),
    ]);
    const [file] = await discoverPiSessionFiles({ roots: [root] });
    const summary = await parsePiSessionFile(file);
    assert.equal(summary.usageNanoAiu, Math.round(0.01 * 100_000_000_000));
});

test("folds copilot usage from compaction entries via active provider", async () => {
    const root = await tempSessionsRoot();
    await writeSession(root, "--Users-dev-project--", "s6.jsonl", [
        header({ id: "018e-s6" }),
        // Pi does not put `provider` on compaction entries; it is inherited from
        // the active assistant turn / model_change.
        copilotTurn({ total: 0.01, ts: Date.UTC(2026, 5, 10, 10) }),
        JSON.stringify({
            type: "compaction",
            id: "c1",
            parentId: "a1",
            timestamp: "2026-06-10T10:05:00.000Z",
            summary: "…",
            tokensBefore: 50000,
            usage: { input: 4000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 4100, cost: { total: 0.006 } },
        }),
    ]);
    const [file] = await discoverPiSessionFiles({ roots: [root] });
    const summary = await parsePiSessionFile(file);
    assert.equal(summary.usageNanoAiu, Math.round(0.016 * 100_000_000_000));
    assert.equal(summary.tokenTotals.inputTokens, 5000);
});

test("does not fold compaction usage when active provider is not copilot", async () => {
    const root = await tempSessionsRoot();
    await writeSession(root, "--Users-dev-project--", "s7.jsonl", [
        header({ id: "018e-s7" }),
        JSON.stringify({ type: "model_change", id: "m1", parentId: null, timestamp: "2026-06-10T09:59:00.000Z", provider: "openai-codex", modelId: "gpt-5.5" }),
        JSON.stringify({
            type: "compaction",
            id: "c1",
            parentId: null,
            timestamp: "2026-06-10T10:05:00.000Z",
            summary: "…",
            tokensBefore: 50000,
            usage: { input: 4000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 4100, cost: { total: 0.006 } },
        }),
    ]);
    const [file] = await discoverPiSessionFiles({ roots: [root] });
    assert.equal(await parsePiSessionFile(file), undefined);
});

test("model_change to github-copilot lets a later compaction be folded", async () => {
    const root = await tempSessionsRoot();
    await writeSession(root, "--Users-dev-project--", "s8.jsonl", [
        header({ id: "018e-s8" }),
        JSON.stringify({ type: "model_change", id: "m1", parentId: null, timestamp: "2026-06-10T09:59:00.000Z", provider: "github-copilot", modelId: "claude-opus-4-8" }),
        JSON.stringify({
            type: "compaction",
            id: "c1",
            parentId: null,
            timestamp: "2026-06-10T10:05:00.000Z",
            summary: "…",
            tokensBefore: 50000,
            usage: { input: 4000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 4100, cost: { total: 0.006 } },
        }),
    ]);
    const [file] = await discoverPiSessionFiles({ roots: [root] });
    const summary = await parsePiSessionFile(file);
    assert.equal(summary.usageNanoAiu, Math.round(0.006 * 100_000_000_000));
    // compaction inherits the active model from the model_change (normalized).
    assert.ok(summary.modelMetrics["claude-opus-4.8"]);
});

test("defaultPiSessionRoots honours PI_CODING_AGENT_DIR and ~", () => {
    const roots = defaultPiSessionRoots({ home: "/home/x", env: { PI_CODING_AGENT_DIR: "~/custom/agent" } });
    assert.deepEqual(roots, ["/home/x/custom/agent/sessions"]);
    const fallback = defaultPiSessionRoots({ home: "/home/x", env: {} });
    assert.deepEqual(fallback, ["/home/x/.pi/agent/sessions"]);
});
