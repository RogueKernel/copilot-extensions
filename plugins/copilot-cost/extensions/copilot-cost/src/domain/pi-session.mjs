// Discovers Pi coding-agent (~/.pi) session logs and converts GitHub Copilot
// usage into the same compact parsed-session shape used by Copilot CLI and
// VS Code telemetry. Only `provider: "github-copilot"` turns are folded, since
// copilot-cost reconciles Copilot spend only.
//
// Pi session format (earendil-works/pi, packages/coding-agent):
//   ~/.pi/agent/sessions/--<encoded-cwd>--/<ts>_<uuid>.jsonl
//   (subagent runs also live at <session>/<hash>/run-<n>/session.jsonl)
// Line 1: {type:"session", id, cwd, timestamp, version}
// Turns:  {type:"message", message:{role:"assistant", provider, model,
//            responseModel?, api, usage:{input,output,cacheRead,cacheWrite,
//            totalTokens, cost:{input,output,cacheRead,cacheWrite,total}}}}
// compaction / branch_summary entries may also carry `usage`.

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { homedir } from "node:os";
import { readdir, stat } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { createInterface } from "node:readline";

import { optNum } from "../math.mjs";
import { SURFACE_PI } from "./session-ledger.mjs";

const COPILOT_PROVIDER = "github-copilot";
const NANO_AIU_PER_USD = 100_000_000_000;
const SESSION_EXTENSION = ".jsonl";

export function defaultPiSessionRoots({ home = homedir(), env = process.env } = {}) {
    const override = stringValue(env.PI_CODING_AGENT_DIR);
    const agentDir = override ? expandTilde(override, home) : join(home, ".pi", "agent");
    return unique([resolve(join(agentDir, "sessions"))]);
}

export async function discoverPiSessionFiles({ roots = defaultPiSessionRoots() } = {}) {
    const files = [];
    for (const root of unique(roots.map((item) => resolve(item)))) {
        files.push(...await jsonlFiles(root));
    }
    return uniqueByPath(files).sort((left, right) => right.mtimeMs - left.mtimeMs);
}

export async function discoverPiSessionGroups(options = {}) {
    return (await discoverPiSessionFiles(options)).map(fileGroup);
}

export async function parsePiSessionGroups(groupsOrFiles) {
    const groups = groupsOrFiles.map((item) => (item.file ? item : fileGroup(item)));
    const parsed = [];
    for (const group of groups) {
        const summary = await parsePiSessionGroup(group);
        if (summary) {
            parsed.push(summary);
        }
    }
    return parsed;
}

export async function parsePiSessionGroup(group) {
    const file = group?.file ?? group;
    return parsePiSessionFile(file);
}

export async function parsePiSessionFile(file) {
    if (extname(file.path).toLowerCase() !== SESSION_EXTENSION) {
        return undefined;
    }

    const summary = {
        id: ledgerId(file),
        surface: SURFACE_PI,
        firstSeenAt: undefined,
        lastSeenAt: undefined,
        usageNanoAiu: undefined,
        tokenTotals: undefined,
        modelMetrics: {},
        eventFileMtimeMs: file.mtimeMs,
        eventFileSize: file.size,
    };

    let totalUsd = 0;
    let sawCopilotUsage = false;
    let activeProvider;
    let activeModel;

    for await (const entry of readJsonlEntries(file.path)) {
        if (entry?.type === "model_change") {
            activeProvider = stringValue(entry.provider) ?? activeProvider;
            activeModel = normalizePiModelName(stringValue(entry.modelId)) ?? activeModel;
            continue;
        }
        if (entry?.type === "message" && entry.message?.role === "assistant") {
            activeProvider = stringValue(entry.message.provider) ?? activeProvider;
            activeModel = modelName(entry.message) ?? activeModel;
        }

        const resolved = copilotUsage(entry, activeProvider);
        if (!resolved) {
            continue;
        }
        sawCopilotUsage = true;
        const at = entryTimestampMs(entry);
        summary.firstSeenAt = minDefined(summary.firstSeenAt, at);
        summary.lastSeenAt = maxDefined(summary.lastSeenAt, at);

        const costUsd = num((resolved.usage.cost ?? {}).total);
        totalUsd += costUsd;
        const nano = usdToNanoAiu(costUsd);
        const tokens = tokenTotalsFromUsage(resolved.usage);
        summary.tokenTotals = addTokenTotals(summary.tokenTotals, tokens);

        const model = resolved.model ?? activeModel;
        if (model) {
            mergeModelMetric(summary, model, { totalNanoAiu: nano, tokenTotals: tokens });
        }
    }

    if (!sawCopilotUsage) {
        return undefined;
    }
    summary.usageNanoAiu = usdToNanoAiu(totalUsd);
    return dropEmpty(summary);
}

// Resolves the Copilot usage for an entry. Assistant messages carry their own
// provider; compaction/branch_summary entries do not, so they inherit the
// provider active at that point in the session (from assistant turns and
// model_change entries) and are folded only when that provider is Copilot.
function copilotUsage(entry, activeProvider) {
    if (!entry || typeof entry !== "object") {
        return undefined;
    }
    if (entry.type === "message") {
        const message = entry.message;
        if (message?.role === "assistant" && message.provider === COPILOT_PROVIDER && message.usage) {
            return { usage: message.usage, model: modelName(message) };
        }
        return undefined;
    }
    if ((entry.type === "compaction" || entry.type === "branch_summary") && entry.usage) {
        const provider = stringValue(entry.provider) ?? activeProvider;
        if (provider === COPILOT_PROVIDER) {
            return { usage: entry.usage, model: normalizePiModelName(stringValue(entry.model)) };
        }
    }
    return undefined;
}

function modelName(message = {}) {
    return normalizePiModelName(stringValue(message.responseModel) ?? stringValue(message.model));
}

function normalizePiModelName(value) {
    const model = stringValue(value)?.replace(/^github-copilot\//i, "");
    return model?.replace(/(\d)-(\d)/g, "$1.$2");
}

function tokenTotalsFromUsage(usage = {}) {
    return addTokenTotals(cleanTokens({
        inputTokens: optNum(usage.input),
        cacheReadTokens: optNum(usage.cacheRead),
        cacheWriteTokens: sumOptional([optNum(usage.cacheWrite), optNum(usage.cacheWrite1h)]),
        outputTokens: optNum(usage.output),
        reasoningTokens: optNum(usage.reasoning),
    }), { requestCount: 1 });
}

function sumOptional(values) {
    let total = 0;
    let found = false;
    for (const value of values) {
        if (value !== undefined) {
            total += value;
            found = true;
        }
    }
    return found ? total : undefined;
}

function entryTimestampMs(entry) {
    return optNum(entry?.message?.timestamp)
        ?? isoToMs(entry?.timestamp)
        ?? isoToMs(entry?.message?.timestamp);
}

function isoToMs(value) {
    if (typeof value === "number") {
        return Number.isFinite(value) ? value : undefined;
    }
    if (typeof value !== "string" || !value.trim()) {
        return undefined;
    }
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? undefined : ms;
}

function usdToNanoAiu(usd) {
    const value = optNum(usd);
    return value === undefined ? 0 : Math.round(value * NANO_AIU_PER_USD);
}

async function jsonlFiles(root) {
    let entries;
    try {
        entries = await readdir(root, { withFileTypes: true });
    } catch (error) {
        if (error?.code === "ENOENT") {
            return [];
        }
        throw error;
    }

    const files = [];
    for (const entry of entries) {
        const path = join(root, entry.name);
        if (entry.isDirectory()) {
            files.push(...await jsonlFiles(path));
            continue;
        }
        if (!entry.isFile() || extname(entry.name).toLowerCase() !== SESSION_EXTENSION) {
            continue;
        }
        const details = await stat(path);
        files.push({ root, path, mtimeMs: details.mtimeMs, size: details.size });
    }
    return files;
}

async function* readJsonlEntries(path) {
    const input = createInterface({
        input: createReadStream(path, { encoding: "utf8" }),
        crlfDelay: Infinity,
    });
    for await (const line of input) {
        const trimmed = line.trim();
        if (!trimmed) {
            continue;
        }
        try {
            yield JSON.parse(trimmed);
        } catch {
            // Partial or truncated JSONL writes are expected; skip unusable rows.
        }
    }
}

function fileGroup(file) {
    return { id: ledgerId(file), file };
}

function ledgerId(file) {
    const root = resolve(file.root ?? file.path);
    return `${SURFACE_PI}:${hash(root).slice(0, 8)}:${sanitize(basename(file.path, extname(file.path)))}`;
}

function cleanTokens(tokens) {
    const cleaned = {};
    for (const [key, value] of Object.entries(tokens)) {
        const number = optNum(value);
        if (number !== undefined) {
            cleaned[key] = number;
        }
    }
    return cleaned;
}

function addTokenTotals(base, patch) {
    if (!patch) {
        return base;
    }
    const totals = { ...(base ?? {}) };
    for (const [key, value] of Object.entries(patch)) {
        const number = optNum(value);
        if (number !== undefined) {
            totals[key] = num(totals[key]) + number;
        }
    }
    return Object.keys(totals).length ? totals : base;
}

function mergeModelMetric(summary, model, patch) {
    const prior = summary.modelMetrics[model] ?? {};
    const nano = optNum(patch.totalNanoAiu);
    summary.modelMetrics[model] = {
        totalNanoAiu: nano === undefined ? prior.totalNanoAiu : num(prior.totalNanoAiu) + nano,
        tokenTotals: addTokenTotals(prior.tokenTotals, patch.tokenTotals),
    };
}

function dropEmpty(summary) {
    const result = {};
    for (const [key, value] of Object.entries(summary)) {
        if (value === undefined) {
            continue;
        }
        if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0) {
            continue;
        }
        result[key] = value;
    }
    return result;
}

function minDefined(current, candidate) {
    const value = optNum(candidate);
    if (value === undefined) {
        return current;
    }
    return current === undefined ? value : Math.min(current, value);
}

function maxDefined(current, candidate) {
    const value = optNum(candidate);
    if (value === undefined) {
        return current;
    }
    return current === undefined ? value : Math.max(current, value);
}

function expandTilde(value, home) {
    if (value === "~") {
        return home;
    }
    if (value.startsWith("~/")) {
        return join(home, value.slice(2));
    }
    return value;
}

function uniqueByPath(files) {
    const byPath = new Map();
    for (const file of files) {
        byPath.set(file.path, file);
    }
    return Array.from(byPath.values());
}

function unique(values) {
    return Array.from(new Set(values));
}

function num(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : 0;
}

function hash(value) {
    return createHash("sha1").update(String(value)).digest("hex");
}

function sanitize(value) {
    return String(value ?? "").replace(/[^a-zA-Z0-9_.-]/g, "-");
}

function stringValue(value) {
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
