import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
    createAgentSession, createCodemodeExtension, DefaultResourceLoader,
    ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import registerContext from "../dist/index.js";
import { waitForSubagents } from "../dist/subagent-wait.js";

/** Use Pi's real tool runner, persistence, command dispatch, and navigation with scripted model responses. */
async function createHarness(t, codemode, onEcho = () => delay(5)) {
    const dir = await mkdtemp(join(tmpdir(), "pi-context-branch-test-"));
    const faux = fauxProvider();
    const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
    modelRuntime.registerNativeProvider(faux.provider);
    const extension = (pi) => {
        registerContext(pi);
        pi.registerTool({
            name: "echo", label: "Echo", description: "Return the submitted text.",
            parameters: Type.Object({ s: Type.String() }),
            async execute(_id, { s }) {
                await onEcho(s);
                return { content: [{ type: "text", text: `echo:${s}` }] };
            },
        });
    };
    const loader = new DefaultResourceLoader({
        cwd: dir, agentDir: dir, noExtensions: true, noSkills: true, noThemes: true, noContextFiles: true,
        extensionFactories: [extension, ...(codemode ? [createCodemodeExtension({ mode: "only" })] : [])],
    });
    await loader.reload();
    const sm = SessionManager.inMemory(dir);
    const { session } = await createAgentSession({
        cwd: dir, agentDir: dir, model: faux.getModel(), modelRuntime, resourceLoader: loader, sessionManager: sm,
        settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
        tools: ["echo", "context_compact", "context_checkpoint", "context_timeline", ...(codemode ? ["codemode"] : [])],
    });
    t.after(async () => {
        session.dispose();
        await rm(dir, { recursive: true, force: true });
    });
    const errors = [];
    await session.bindExtensions({
        onError: (error) => errors.push(error),
        commandContextActions: {
            waitForIdle: () => session.waitForIdle(),
            navigateTree: (id, options) => session.navigateTree(id, options),
        },
    });
    await session.prompt("/acm enable");
    return { faux, session, sm, errors };
}

for (const codemode of [false, true]) {
    test(`real Pi branches after ${codemode ? "the whole codemode script and its store writes" : "all sibling tools finish"}`, { timeout: 10000 }, async (t) => {
        const { faux, session, sm, errors } = await createHarness(t, codemode);
        faux.setResponses([fauxAssistantMessage("ANCHOR")]);
        await session.prompt("First task");
        const target = sm.getLeafId();
        sm.appendLabelChange(target, "phase-start");

        // The next provider request must already be on the new path and see the completed batch output.
        const compact = { target: "phase-start", summary: "HANDOFF", backupCheckpoint: "old-path" };
        const calling = codemode ? [fauxToolCall("codemode", { code: [
            `await tools.context_compact(${JSON.stringify(compact)});`,
            "text(await tools.echo({ s: 'COMPLETED' })); store('after-compact', 42);",
        ].join("\n") }, { id: "parent/opaque" })] : [
            fauxToolCall("context_compact", compact, { id: "compact" }),
            fauxToolCall("echo", { s: "COMPLETED" }, { id: "sibling" }),
        ];
        let continuation;
        faux.setResponses([
            fauxAssistantMessage(calling),
            (context) => {
                continuation = context.messages;
                return codemode ? fauxAssistantMessage([fauxToolCall("codemode", { code: "text(load('after-compact'));" }, { id: "read-store" })])
                    : fauxAssistantMessage([fauxToolCall("context_checkpoint", { name: "continued" }, { id: "resumed-checkpoint" })]);
            },
            fauxAssistantMessage("CONTINUED"),
        ]);
        await session.prompt("REMOVE_THIS_SUFFIX");
        // The branch continuation is a new run, scheduled once the old run settles.
        for (let attempt = 0; attempt < 160 && faux.getPendingResponseCount() > 0 && !errors.length; attempt++) await delay(20);
        await session.waitForIdle();
        assert.deepEqual(errors, []);
        assert.equal(faux.getPendingResponseCount(), 0, JSON.stringify(sm.getEntries().flatMap((entry) => {
            if (entry.type === "custom_message") return [entry.content];
            if (entry.type === "message" && entry.message.role === "toolResult") return [entry.message.content];
            return [entry.type];
        })));
        const messages = JSON.stringify(continuation.filter((message) => message.role !== "system"));
        assert.match(messages, /HANDOFF/);
        assert.match(messages, /echo:COMPLETED/);
        assert.doesNotMatch(messages, /REMOVE_THIS_SUFFIX|compact start/);

        // Raw results stay reachable from the backup, while the active branch contains one native summary.
        const summary = sm.getBranch().find((entry) => entry.type === "branch_summary");
        assert.ok(summary, "a branch summary is active");
        const oldBranch = sm.getBranch(summary.fromId);
        assert.ok(oldBranch.some((entry) => sm.getLabel(entry.id) === "old-path"));
        assert.match(JSON.stringify(oldBranch), /REMOVE_THIS_SUFFIX.*echo:COMPLETED/s);
        const output = sm.getBranch().find((entry) => entry.type === "custom_message" && entry.customType === "pi-context-codemode-output");
        assert.equal(output.parentId, target);
        assert.equal(summary.details.piContextTargetId, target);
        if (codemode) {
            const storeRead = sm.getBranch().find((entry) => entry.type === "message" && entry.message.toolCallId === "read-store");
            assert.equal(storeRead.message.content.at(-1).text.trim(), "42");
        } else {
            // A targetless checkpoint immediately after compaction skips the hidden continuation notice.
            assert.equal(sm.getLabel(summary.id), "continued");
            await session.navigateTree(summary.fromId);
            faux.setResponses([
                fauxAssistantMessage([fauxToolCall("context_timeline", {}, { id: "recovery-timeline" })]),
                fauxAssistantMessage("INSPECTED"),
            ]);
            await session.prompt("Inspect the original path");
            const timeline = sm.getBranch().find((entry) => entry.type === "message" && entry.message.toolCallId === "recovery-timeline");
            assert.match(timeline.message.content[0].text, new RegExp(`${summary.id}.*off-path.*\\[SUMMARY\\].*HANDOFF`));
        }
    });
}

test("an unjoined codemode host call prevents compaction before the old run stops", { timeout: 10000 }, async (t) => {
    let started = false, finished = false;
    let releaseSlowCall;
    const slowCall = new Promise((resolve) => { releaseSlowCall = resolve; });
    const { faux, session, sm, errors } = await createHarness(t, true, async (text) => {
        if (text !== "detached") return;
        started = true;
        await slowCall;
        finished = true;
    });
    try {
        faux.setResponses([fauxAssistantMessage("ANCHOR")]);
        await session.prompt("First task");
        sm.appendLabelChange(sm.getLeafId(), "phase-start");
        faux.setResponses([
            fauxAssistantMessage([fauxToolCall("codemode", { code: [
                "await tools.context_compact({ target: 'phase-start', summary: 'HANDOFF' });",
                "await Promise.race([tools.echo({ s: 'detached' }), tools.echo({ s: 'fast' })]);",
            ].join("\n") }, { id: "race-script" })]),
            fauxAssistantMessage("STAYED"),
        ]);
        await session.prompt("Stay on this path");
        assert.deepEqual(errors, []);
        assert.equal(started, true);
        assert.equal(finished, false);
        assert.equal(faux.getPendingResponseCount(), 0);
        assert.equal(sm.getEntries().some((entry) => entry.type === "branch_summary"), false);
        const notice = sm.getBranch().findLast((entry) => entry.type === "custom_message" && entry.customType === "pi-context");
        assert.match(notice.content, /a nested tool was still running/);
    } finally {
        releaseSlowCall();
    }
});

test("Pi waits for a background subagent and compacts only after a fresh handoff", { timeout: 10000 }, async (t) => {
    const serviceKey = Symbol.for("@gotgenes/pi-subagents:service");
    const previous = Object.getOwnPropertyDescriptor(globalThis, serviceKey);
    let markWaiting, finishChild;
    const waiting = new Promise((resolve) => { markWaiting = resolve; });
    const child = new Promise((resolve) => { finishChild = resolve; });
    let active = true;
    let abortedWhileActive = false;
    let session;
    globalThis[serviceKey] = {
        hasRunning: () => active,
        waitForAll: () => {
            // Mirror pi-subagents' parent abort listener while the child remains active.
            session.agent.signal.addEventListener("abort", () => { abortedWhileActive = active; }, { once: true });
            markWaiting();
            return child;
        },
    };
    t.after(() => {
        if (previous) Object.defineProperty(globalThis, serviceKey, previous);
        else delete globalThis[serviceKey];
    });
    const harness = await createHarness(t, false);
    const { faux, sm, errors } = harness;
    session = harness.session;
    // A child loads its own copy of pi-subagents and overwrites the global slot.
    globalThis[serviceKey] = { hasRunning: () => false, waitForAll: async () => {} };

    faux.setResponses([fauxAssistantMessage("ANCHOR")]);
    await session.prompt("First task");
    sm.appendLabelChange(sm.getLeafId(), "phase-start");
    faux.setResponses([
        fauxAssistantMessage([fauxToolCall("context_compact", { target: "phase-start", summary: "STALE_HANDOFF" })]),
        (context) => {
            const messages = JSON.stringify(context.messages);
            assert.match(messages, /Collect their results before retrying/);
            assert.match(messages, /SUBAGENT_RESULT/);
            assert.equal(sm.getEntries().some((entry) => entry.type === "branch_summary"), false);
            return fauxAssistantMessage([fauxToolCall("context_compact", { target: "phase-start", summary: "FRESH_HANDOFF" })]);
        },
        fauxAssistantMessage("CONTINUED"),
    ]);
    const run = session.prompt("Compact with a child running");
    try {
        assert.equal(await Promise.race([waiting.then(() => "waiting"), run.then(() => "settled")]), "waiting");
        assert.equal(faux.getPendingResponseCount(), 2);
        assert.equal(session.agent.signal.aborted, false);
        // The child's outcome arrives on the original path before the parent writes the second summary.
        await session.sendCustomMessage({ customType: "subagent-notification", content: "SUBAGENT_RESULT", display: true }, { triggerTurn: false });
    } finally {
        active = false;
        finishChild();
        await run;
    }
    for (let attempt = 0; attempt < 160 && faux.getPendingResponseCount() > 0 && !errors.length; attempt++) await delay(20);
    await session.waitForIdle();
    assert.deepEqual(errors, []);
    assert.equal(abortedWhileActive, false);
    assert.equal(faux.getPendingResponseCount(), 0);
    const summaries = sm.getEntries().filter((entry) => entry.type === "branch_summary");
    assert.equal(summaries.length, 1);
    assert.match(summaries[0].summary, /FRESH_HANDOFF/);
});

test("codemode context_checkpoint skips the in-flight assistant call so rollback leaves no unanswered toolCall", { timeout: 10000 }, async (t) => {
    const { faux, session, sm, errors } = await createHarness(t, true);
    faux.setResponses([
        fauxAssistantMessage([fauxToolCall("codemode", { code: "text(await tools.echo({ s: 'STEP1' }));" }, { id: "step1" })]),
        fauxAssistantMessage([fauxToolCall("codemode", { code: [
            "text(await tools.echo({ s: 'STEP2' }));",
            "text(await tools.context_checkpoint({ name: 'after-step1' }));",
        ].join("\n") }, { id: "step2" })]),
        fauxAssistantMessage("DONE"),
    ]);
    await session.prompt("Run two codemode steps");
    assert.deepEqual(errors, []);

    const step1Result = sm.getBranch().find((entry) => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === "step1");
    const step2Assistant = sm.getBranch().find((entry) => entry.type === "message" && entry.message.role === "assistant" && entry.message.content.some((c) => c.type === "toolCall" && c.id === "step2"));
    assert.ok(step1Result, "step1 toolResult exists");
    assert.ok(step2Assistant, "step2 assistant exists");
    // Checkpoint created inside step2 must anchor on the completed step1 toolResult, not the in-flight step2 assistant call.
    assert.equal(sm.getLabel(step1Result.id), "after-step1");
    assert.equal(sm.getLabel(step2Assistant.id), undefined);

    // Compacting back to that checkpoint must not leave any unanswered toolCall on the new branch.
    let continuation;
    faux.setResponses([
        fauxAssistantMessage([fauxToolCall("codemode", { code: "text(await tools.context_compact({ target: 'after-step1', summary: 'BACK_TO_STEP1' }));" }, { id: "compact-call" })]),
        (context) => {
            continuation = context.messages;
            return fauxAssistantMessage("RESUMED");
        },
    ]);
    await session.prompt("Roll back to after-step1");
    for (let attempt = 0; attempt < 160 && faux.getPendingResponseCount() > 0 && !errors.length; attempt++) await delay(20);
    await session.waitForIdle();
    assert.deepEqual(errors, []);
    assert.equal(faux.getPendingResponseCount(), 0);
    const toolResults = continuation.filter((m) => m.role === "toolResult");
    assert.equal(toolResults.some((m) => m.isError && JSON.stringify(m.content).includes("No result provided")), false);
    assert.equal(toolResults.some((m) => m.toolCallId === "step2"), false);
    assert.equal(toolResults.some((m) => m.toolCallId === "step1"), true);
});

test("interrupting the compaction wait releases the parent boundary without waiting for the child", { timeout: 2000 }, async () => {
    let finishChild;
    const child = new Promise((resolve) => { finishChild = resolve; });
    const signal = new AbortController();
    const waiting = waitForSubagents({ hasRunning: () => true, waitForAll: () => child }, signal.signal);
    try {
        signal.abort();
        await waiting;
    } finally {
        finishChild();
    }
});
