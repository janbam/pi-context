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

/** Use Pi's real tool runner, persistence, command dispatch, and navigation with scripted model responses. */
async function createHarness(t, codemode) {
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
                await delay(5);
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
                    : fauxAssistantMessage("CONTINUED");
            },
            ...(codemode ? [fauxAssistantMessage("CONTINUED")] : []),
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
        if (codemode) {
            const storeRead = sm.getBranch().find((entry) => entry.type === "message" && entry.message.toolCallId === "read-store");
            assert.equal(storeRead.message.content.at(-1).text.trim(), "42");
        }
    });
}
