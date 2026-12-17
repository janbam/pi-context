import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import registerContext from "../dist/index.js";

const AcquireCommand = "pi-context-acquire-command-context";

function createHarness({ dispatch = "immediate", idle = async () => {}, cancelled = false, codemode = false } = {}) {
    const commands = new Map();
    const tools = new Map();
    const events = new Map();
    const sent = [];
    const notifications = [];
    const operations = [];
    const request = { id: "aaaaaaaa", type: "message", message: {
        role: "assistant", content: [{ type: "toolCall", id: codemode ? "parent/id" : "call", name: codemode ? "codemode" : "context_compact", arguments: {} }],
    } };
    const entries = [{ id: "bbbbbbbb", type: "message", message: { role: "user" } }, request];
    const labels = new Map();
    const carried = [];
    const results = [];
    let leaf = "aaaaaaaa";
    let completed = false;
    let queued = false;
    function append(entry) {
        entries.push(entry);
        leaf = entry.id;
    }
    function addResult(message) {
        const entry = { id: `result-${results.length}`, type: "message", message: { role: "toolResult", ...message } };
        results.push(entry);
        append(entry);
    }
    const ctx = {
        sessionManager: {
            getLeafId: () => leaf,
            getLabel: (id) => labels.get(id),
            getEntry: (id) => entries.find((entry) => entry.id === id),
            getTree: () => entries.map((entry) => ({ entry, children: [] })),
            getBranch: () => entries,
            getEntries: () => entries,
            // Resumed session with ACM already enabled.
            getSessionState: () => ({ enabled: true }),
            branchWithSummary: (target, summary) => {
                operations.push(["summary", target, summary]);
                leaf = "cccccccc";
                return leaf;
            },
            branch: (target) => { leaf = target; },
            appendCustomMessageEntry: (type, content, display, details) => {
                carried.push({ type, content, display, details });
                leaf = "output";
            },
            appendCustomEntry: (type, data) => {
                carried.push({ type, data });
                leaf = "store-delta";
            },
        },
        getContextUsage: () => undefined,
        hasPendingMessages: () => queued,
        abort: () => operations.push(["abort"]),
        ui: {
            notify: (...args) => notifications.push(args),
            getEditorText: () => assert.fail("must not read editor"),
            setEditorText: () => assert.fail("must not overwrite editor"),
        },
    };
    const commandCtx = {
        ...ctx,
        waitForIdle: async () => {
            operations.push(["idle"]);
            await idle();
        },
        navigateTree: async (target) => {
            operations.push(["navigate", target, leaf]);
            if (!cancelled) leaf = target;
            return { cancelled };
        },
    };
    const pi = {
        registerCommand: (name, definition) => commands.set(name, definition),
        registerTool: (definition) => tools.set(definition.name, definition),
        on: (name, handler) => events.set(name, handler),
        getSessionState: () => undefined,
        setSessionState: () => {},
        getActiveTools: () => [],
        setActiveTools: () => {},
        setLabel: (id, name) => labels.set(id, name),
        sendMessage: (...args) => operations.push(["continue", ...args]),
        sendUserMessage: (content, options) => {
            sent.push({ content, options });
            if (content !== `/${AcquireCommand}`) return;
            assert.equal(options.expandPromptTemplates, true);
            if (dispatch === "throw") throw new Error("dispatch failed");
            if (dispatch === "immediate") void commands.get(AcquireCommand).handler("", commandCtx);
            if (dispatch === "async") queueMicrotask(() => commands.get(AcquireCommand).handler("", commandCtx));
        },
    };
    registerContext(pi);
    events.get("session_start")({ reason: "resume" }, ctx);
    return {
        sent, notifications, operations, commandCtx, carried, append, addResult, labels,
        queueMessage: () => { queued = true; },
        checkpoint: (name, target) => tools.get("context_checkpoint").execute("checkpoint", { name, target }, undefined, undefined, ctx),
        manual: (args = "enable") => commands.get("acm").handler(args, commandCtx),
        emit: (name, overrides = {}) => {
            if (name !== "turn_end") return events.get(name)?.({}, ctx);
            if (completed && !codemode && !results.some(({ message }) => message.toolName === "context_compact")) {
                addResult({ toolCallId: "call", toolName: "context_compact", content: [] });
            }
            return events.get(name)({
                message: request.message, messageEntryId: request.id,
                toolResults: results.map(({ message }) => message), toolResultEntryIds: results.map(({ id }) => id),
                outcome: "completed", entries: [], ...overrides,
            }, ctx);
        },
        async compact(signal, params = {}) {
            const result = await tools.get("context_compact").execute(codemode ? "parent/id/1" : "call", {
                target: "bbbbbbbb", summary: "Stable result; continue with validation.", ...params,
            }, signal, undefined, ctx);
            completed = true;
            return result;
        },
    };
}

for (const dispatch of ["immediate", "async"]) {
    test(`automatically acquires command ctx with ${dispatch} dispatch and reuses it`, async () => {
        const h = createHarness({ dispatch });
        await assert.rejects(h.compact(undefined, { target: "missing" }), /was not found/);
        assert.equal((await h.compact()).content[0].text, "compact start");
        assert.deepEqual(h.sent, [{
            content: `/${AcquireCommand}`,
            options: { deliverAs: "followUp", expandPromptTemplates: true },
        }]);
        assert.deepEqual(h.operations, []);
        assert.deepEqual(h.notifications, []);
    });
}

test("manual /acm enable captures command ctx and avoids automatic dispatch", async () => {
    const h = createHarness();
    await h.manual();
    await h.compact();
    assert.deepEqual(h.sent, []);
    assert.equal(h.notifications.length, 1);
});

test("waits for idle before creating a summary and continuing", async () => {
    let releaseIdle;
    const idle = new Promise((resolve) => { releaseIdle = resolve; });
    const h = createHarness({ idle: () => idle });
    await h.compact();
    await h.emit("turn_end");
    await h.emit("agent_end");
    await delay(10);
    assert.deepEqual(h.operations.map(([name]) => name), ["abort", "idle"]);
    releaseIdle();
    await delay(10);
    assert.deepEqual(h.operations.map(([name]) => name), ["abort", "idle", "summary", "navigate", "continue"]);
});

test("dispatch failure does not schedule compaction or alter the editor", async () => {
    const h = createHarness({ dispatch: "throw" });
    await assert.rejects(h.compact(), /dispatch failed/);
    await h.emit("turn_end");
    await h.emit("agent_end");
    assert.deepEqual(h.operations, []);
});

test("missing command callback times out without scheduling compaction and permits retry", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const h = createHarness({ dispatch: "none" });
    const failed = assert.rejects(h.compact(), /command context acquisition timed out/);
    t.mock.timers.tick(5000);
    await failed;
    await h.emit("turn_end");
    assert.deepEqual(h.operations, []);
    await h.manual();
    assert.equal((await h.compact()).content[0].text, "compact start");
});

test("/acm disable during pending acquisition settles it without scheduling compaction", async () => {
    const h = createHarness({ dispatch: "none" });
    const failed = assert.rejects(h.compact(), /cancelled before compaction started/);
    // The disable command's ctx resolves the pending acquisition; execute must see the new state.
    await h.manual("disable");
    await failed;
    await h.emit("turn_end");
    await h.emit("agent_end");
    await delay(10);
    assert.deepEqual(h.operations, []);
});

test("session shutdown rejects pending acquisition and a new instance acquires its own ctx", async () => {
    const h = createHarness({ dispatch: "none" });
    const failed = assert.rejects(h.compact(), /session closed/);
    await h.emit("session_shutdown");
    await failed;
    assert.deepEqual(h.operations, []);
    const next = createHarness();
    await next.compact();
    assert.equal(next.sent.length, 1);
});

test("session shutdown while idle is pending prevents stale navigation", async () => {
    let releaseIdle;
    const idle = new Promise((resolve) => { releaseIdle = resolve; });
    const h = createHarness({ idle: () => idle });
    await h.compact();
    await h.emit("turn_end");
    await h.emit("agent_end");
    await delay(10);
    await h.emit("session_shutdown");
    releaseIdle();
    await delay(10);
    assert.deepEqual(h.operations.map(([name]) => name), ["abort", "idle"]);
});

for (const entry of [
    { id: "user-after-request", type: "message", message: { role: "user", content: "New instruction" } },
    { id: "sibling-result", type: "message", message: { role: "toolResult", toolCallId: "sibling", toolName: "bash", content: [] } },
    { id: "turn-end-message", type: "custom_message", customType: "other-extension", content: "New context" },
]) {
    test(`cancels when ${entry.id} arrives before agent_end`, async () => {
        const h = createHarness();
        await h.compact();
        h.append(entry);
        await h.emit("turn_end");
        await h.emit("agent_end");
        await delay(10);
        assert.equal(h.operations.some(([name]) => name === "summary"), false);
        assert.ok(h.notifications.some(([message]) => message.includes("cancelled")));
    });
}

test("cancels for contextual entries appended by hooks before compact execute", async () => {
    const h = createHarness();
    h.append({ id: "preflight-message", type: "custom_message", content: "New context" });
    await h.compact();
    await h.emit("turn_end");
    await h.emit("agent_end");
    await delay(10);
    assert.equal(h.operations.some(([name]) => name === "summary"), false);
});

test("allows own compact result and the empty abort boundary before agent_end", async () => {
    const h = createHarness();
    await h.compact();
    await h.emit("turn_end");
    h.append({ id: "abort-boundary", type: "message", message: {
        role: "assistant", stopReason: "error", errorMessage: "This operation was aborted", content: [],
    } });
    await h.emit("agent_end");
    await delay(10);
    assert.equal(h.operations.filter(([name]) => name === "summary").length, 1);
});

test("aborted tool does not start compaction after acquiring ctx", async () => {
    const h = createHarness();
    await assert.rejects(h.compact(AbortSignal.abort()), /cancelled before compaction started/);
    await h.emit("turn_end");
    assert.deepEqual(h.operations, []);
});

test("finished nested compaction carries the entire batch and the codemode store to the new branch", async () => {
    const h = createHarness({ codemode: true });
    await h.compact(undefined, { backupCheckpoint: "old-path" });
    assert.deepEqual(h.operations, [], "scheduling compact cannot stop tools still running");
    h.append({ id: "store", type: "custom", customType: "codemode-store", data: { set: { keep: 42 }, delete: [] } });
    h.addResult({ toolCallId: "parent/id", toolName: "codemode", nestedCalls: { calls: [
        { id: "parent/id/1", name: "context_compact", status: "ok" },
    ] }, content: [{ type: "text", text: "script output after compact" }] });
    h.addResult({ toolCallId: "sibling", toolName: "read", content: [{ type: "text", text: "sibling output" }] });
    await h.emit("turn_end");
    await h.emit("agent_end");
    await delay(10);
    assert.deepEqual(h.operations.map(([name]) => name), ["abort", "idle", "summary", "navigate", "continue"]);
    assert.deepEqual(h.operations.find(([name]) => name === "navigate"), ["navigate", "cccccccc", "result-1"]);
    assert.equal(h.labels.get("result-1"), "old-path");
    assert.deepEqual(h.carried[0].content.slice(1).map(({ text }) => text), ["\n[codemode]\n", "script output after compact", "\n[read]\n", "sibling output"]);
    assert.deepEqual(h.carried[1], { type: "codemode-store", data: { set: { keep: 42 }, delete: [] } });
});

test("queued user input prevents a run abort and leaves the branch active", async () => {
    const h = createHarness();
    await h.compact();
    h.queueMessage();
    await h.emit("turn_end");
    await h.emit("agent_end");
    assert.deepEqual(h.operations, []);
    assert.match(h.notifications[0][0], /new input is queued/);
});

test("disabling ACM releases a pending subagent wait without stopping the child", { timeout: 2000 }, async (t) => {
    const key = Symbol.for("@gotgenes/pi-subagents:service");
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    let finishChild;
    const child = new Promise((resolve) => { finishChild = resolve; });
    globalThis[key] = { hasRunning: () => true, waitForAll: () => child };
    t.after(() => {
        finishChild();
        if (previous) Object.defineProperty(globalThis, key, previous);
        else delete globalThis[key];
    });

    const h = createHarness();
    await h.compact();
    const boundary = h.emit("turn_end");
    await h.manual("disable");
    await boundary;
    await h.emit("agent_end");
    assert.deepEqual(h.operations, [], "no abort, branch switch, or continuation");
});

test("duplicate compact requests invalidate the entire step even if the second error is caught", async () => {
    const h = createHarness();
    await h.compact();
    await assert.rejects(h.compact(), /only one compact request/);
    await h.emit("turn_end");
    await h.emit("agent_end");
    assert.deepEqual(h.operations, []);
    assert.match(h.notifications[0][0], /more than one compact request/);
});

test("a failed codemode script cannot switch branches after scheduling compaction", async () => {
    const h = createHarness({ codemode: true });
    await h.compact();
    h.addResult({ toolCallId: "parent/id", toolName: "codemode", isError: true, nestedCalls: { calls: [
        { id: "parent/id/1", name: "context_compact", status: "ok" },
    ] }, content: [{ type: "text", text: "script failed after scheduling compaction" }] });
    await h.emit("turn_end");
    await h.emit("agent_end");
    assert.deepEqual(h.operations, []);
    assert.match(h.notifications[0][0], /verifiable compact result/);
});

test("cancelled tree navigation keeps the original leaf and reports failure instead of completion", async () => {
    const h = createHarness({ cancelled: true });
    await h.compact();
    await h.emit("turn_end");
    await h.emit("agent_end");
    await delay(10);
    assert.equal(h.commandCtx.sessionManager.getLeafId(), "result-0");
    assert.match(h.notifications.at(-1)[0], /tree navigation was cancelled/);
    assert.match(h.operations.at(-1)[1].content, /recoverable summary branch/);
});

test("checkpoint names resolve before hex IDs and never replace an existing label", async () => {
    const h = createHarness();
    await assert.rejects(h.checkpoint("ROOT", "bbbbbbbb"), /reserved/);
    await assert.rejects(h.checkpoint("aaaaaaaa", "bbbbbbbb"), /already an entry ID/);
    await h.checkpoint("abcdef12", "bbbbbbbb");
    await assert.rejects(h.checkpoint("overwrite", "bbbbbbbb"), /already has checkpoint/);
    await h.compact(undefined, { target: "abcdef12" });
    await h.emit("turn_end");
    await h.emit("agent_end");
    await delay(10);
    assert.equal(h.operations.find(([name]) => name === "summary")[1], "bbbbbbbb");
});
