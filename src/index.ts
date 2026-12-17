import {
    type ExtensionAPI,
    type SessionManager,
    type SessionEntry,
    type SessionTreeNode,
    type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import {
    type TextContent,
    type ImageContent,
    type ToolCall,
} from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";
import {
    AcmSessionStateKey,
    applyAcmToolLoadout,
    isNewSessionStart,
    loadAcmConfig,
    readAcmEnabled,
    resolveAcmAction,
    type AcmSessionState,
} from "./acm.js";
import { CodemodeStoreEntryType, collectCompactOutput, compactStoreDelta, findCompactRequest, hasUnfinishedTools } from "./compact-step.js";
import { getSubagentsService, waitForSubagents, type SubagentsService } from "./subagent-wait.js";
import {
    describeHistoryInterval,
    estimateHistoryTokens,
    formatContextUsage,
    formatTokens,
    isContextTool as isInternal,
    parseCheckpointPhase,
    RetainedCompactOutputType,
    wrapSystemNotification,
} from "./utils.js";

const PiContextCustomMessageType = "pi-context";
/** Private command dispatched only to acquire session-bound navigation context; `/acm` would toggle state. */
const AcmCommandContextCommand = "pi-context-acquire-command-context";

const PassiveCompactionEntryTypes = new Set<SessionEntry["type"]>([
    "custom",
    "label",
    "session_info",
    "model_change",
    "thinking_level_change",
]);

/**
 * Detect contextual entries outside the verified compact step, even if a hook
 * appended them before `turn_end`. Passive records and the abort marker are safe.
 */
export const didConversationAdvance = (
    branch: readonly SessionEntry[],
    requestLeaf: string | null,
    stepResultIds: ReadonlySet<string> = new Set(),
): boolean => {
    if (!requestLeaf) return true;

    const requestIndex = branch.findIndex((entry) => entry.id === requestLeaf);
    if (requestIndex === -1) return true;

    return branch.slice(requestIndex + 1).some((entry) => {
        if (PassiveCompactionEntryTypes.has(entry.type) || stepResultIds.has(entry.id)) return false;
        if (entry.type === "message") {
            const message = entry.message;
            if (message.role === "assistant" && message.content.length === 0 &&
                (message.stopReason === "aborted" ||
                    (message.stopReason === "error" && message.errorMessage === "This operation was aborted"))) return false;
        }
        return true;
    });
};

/**
 * Keep a compaction branch point from preceding the path's initial system message.
 * A summary placed before it would lead the new path: providers with mid-conversation
 * system messages would send the summary ahead of the prompt, and the continuation would
 * have to redeclare the whole prompt without extension sections. Branching at the initial
 * system message keeps the original prompt head, cache prefix, and sections in place.
 * Moves only across passive setup entries: a conversation entry before the head (an older
 * root compaction's summary, a legacy session's history) must still be dropped, so such
 * targets stay put. Targets at or after the head, or not on `branch`, are unchanged too.
 */
export const anchorAfterInitialSystemMessage = (branch: readonly SessionEntry[], targetId: string): string => {
    const systemIndex = branch.findIndex((entry) => entry.type === "message" && entry.message.role === "system");
    const targetIndex = branch.findIndex((entry) => entry.id === targetId);
    if (systemIndex === -1 || targetIndex === -1 || targetIndex >= systemIndex) return targetId;
    const between = branch.slice(targetIndex + 1, systemIndex);
    return between.every((entry) => PassiveCompactionEntryTypes.has(entry.type)) ? branch[systemIndex].id : targetId;
};

/** Prefer the newest matching checkpoint on the active path, then search other paths. */
const findCheckpoint = (sm: SessionManager, name: string): string | undefined => {
    const branch = sm.getBranch();
    for (let index = branch.length - 1; index >= 0; index--) {
        if (sm.getLabel(branch[index].id) === name) return branch[index].id;
    }

    // Keep checkpoints on other branches discoverable without recursing on long paths.
    const stack: SessionTreeNode[] = [...sm.getTree()];
    while (stack.length > 0) {
        const n = stack.pop()!;
        if (sm.getLabel(n.entry.id) === name) return n.entry.id;
        stack.push(...n.children);
    }
};

/** Resolve checkpoint names before raw IDs, including hex-like checkpoint names. */
const resolveTargetId = (sm: SessionManager, target: string): string => {
    if (target.toLowerCase() === "root") return sm.getBranch()[0]?.id ?? target;
    return findCheckpoint(sm, target) ?? target;
};

/** Reserve names that identify exactly one checkpoint, including pending backups. */
const checkpointNameError = (sm: SessionManager, name: string, pendingName?: string): string | undefined => {
    if (!name.trim()) return "Checkpoint name must not be empty.";
    if (name.toLowerCase() === "root") return "Checkpoint name 'root' is reserved.";
    if (sm.getEntry(name)) return `Checkpoint name '${name}' is already an entry ID.`;
    const existing = findCheckpoint(sm, name);
    if (existing) return `Checkpoint '${name}' already exists at ${existing}.`;
    if (name === pendingName) return `Checkpoint '${name}' is reserved for a pending compaction backup.`;
};

const ContextTimelineDescription = "Inspect the active conversation path as a structural map: checkpoints, summaries/compactions, branch points, user turns, and current position. Use when orientation or compact target selection depends on the shape of history. Folded intervals show historical token estimates, not reclaimable space.";
const ContextTimelineParams = Type.Object({
    limit: Type.Optional(Type.Number({ description: "Maximum visible timeline entries (default: 50)." })),
    verbose: Type.Optional(Type.Boolean({ description: "If true, show all messages including internal context-tool traffic. If false (default), collapse to structural milestones." })),
});

const ContextCompactDescription = "Create a summarized continuation branch from an earlier checkpoint or history node. The selected target is the branch point; the summary must restore the useful state from the compacted path after that target. This changes conversation history only; it does not modify or roll back disk files or external systems.";
const ContextCompactParams = Type.Object({
    target: Type.String({ description: "Checkpoint name, history node ID, or root to use as the branch point for the summarized continuation." }),
    summary: Type.String({ description: "Handoff summary injected into the new continuation branch. Restore current task/state, decisions/constraints, important external side effects (changed files, processes, browser/tickets/remote state), validation status, source anchors/evidence/open questions likely needed soon, and explicit next step. Do not rely on backupCheckpoint for details needed in the next phase." }),
    backupCheckpoint: Type.Optional(Type.String({ description: "Optional checkpoint name to label the current conversation state before branching. This is only a recovery pointer; the summary must still contain the state needed to continue." })),
});

const ContextCheckpointDescription = "Create a named anchor by labeling a conversation history node. This does not branch, summarize, or affect external state; it only makes the point easy to find later in timeline or compact target selection.";
const ContextCheckpointParams = Type.Object({
    name: Type.String({ description: "Unique <scope>-<phase> name; phase suffixes: start, done (stable result), pivot (change approach), pause, resume. Keep scope consistent within a phase's lifecycle; other names remain ordinary anchors." }),
    target: Type.Optional(Type.String({ description: "Optional history node ID or checkpoint name to label. Defaults to the current meaningful position near the conversation head." })),
});

/** A request staged by the compact call and sealed only after the full batch persists. */
type CompactRequest = Static<typeof ContextCompactParams> & {
    tid: string;
    usageBeforeText: string;
    /** Assistant entry holding the compact tool call; advancement is measured from here. */
    requestLeaf: string;
    toolCallId: string;
    parentCallId?: string;
    invalidated?: boolean;
    /** Releases a pending scheduler wait if this request is dropped. */
    subagentWait?: AbortController;
    step?: {
        resultIds: ReadonlySet<string>;
        backupId: string;
        output: (TextContent | ImageContent)[];
    };
};

export default function (pi: ExtensionAPI) {
    if (typeof pi.getSessionState !== "function" || typeof pi.setSessionState !== "function") {
        throw new Error("pi-context requires a pi version with session-global extension state support");
    }

    let acmEnabled = false;
    let runtimeActive = true;
    let commandCtx: ExtensionCommandContext | null = null;
    let compactRequest: CompactRequest | null = null;
    let subagentsService: SubagentsService | undefined;
    let pendingCommandContext: Promise<ExtensionCommandContext> | null = null;
    let resolveCommandContext: ((ctx: ExtensionCommandContext) => void) | undefined;
    let rejectCommandContext: ((error: Error) => void) | undefined;

    /** Discard the handoff and release any wait that still holds the parent turn boundary. */
    const clearCompactRequest = (): void => {
        compactRequest?.subagentWait?.abort();
        compactRequest = null;
    };

    /** Inject an extension notification through Pi's user-role custom-message boundary. */
    const sendSystemNotification = (content: string): void => {
        pi.sendMessage({
            customType: PiContextCustomMessageType,
            content: wrapSystemNotification(content),
            display: false,
        }, {
            triggerTurn: true,
            deliverAs: "followUp",
        });
    };

    /** Persist the effective ACM state session-globally, outside the conversation tree. */
    const persistAcmState = (): void => {
        pi.setSessionState(AcmSessionStateKey, { enabled: acmEnabled });
    };

    /**
     * Make the durable tool loadout match ACM state. Uses setActiveTools, not per-run
     * selectedTools: triggered runs rebuild from the live loadout, so per-run edits
     * would flap the tools on every compaction continuation. Skips no-op writes so an
     * unchanged state never produces a tool delta.
     */
    const syncAcmTools = (): void => {
        const active = pi.getActiveTools();
        const next = applyAcmToolLoadout(active, acmEnabled);
        if (next.length !== active.length) pi.setActiveTools(next);
    };

    /** Record a session-bound command context and settle any pending acquisition with it. */
    const captureCommandContext = (ctx: ExtensionCommandContext): void => {
        commandCtx = ctx;
        resolveCommandContext?.(ctx);
    };

    /**
     * Return the command context required for tree navigation, acquiring it on first use.
     * Rejects after 5s when the host cannot dispatch extension commands from a running tool.
     */
    async function ensureCommandContext(): Promise<ExtensionCommandContext> {
        if (commandCtx) return commandCtx;
        if (pendingCommandContext) return pendingCommandContext;

        // sendUserMessage is fire-and-forget; the private command handler resolves the promise.
        let timeout: ReturnType<typeof setTimeout> | undefined;
        pendingCommandContext = new Promise<ExtensionCommandContext>((resolve, reject) => {
            resolveCommandContext = resolve;
            rejectCommandContext = reject;
            timeout = setTimeout(() => reject(new Error(
                "context_compact: automatic command context acquisition timed out. Requires Pi >= 0.84.2 with extension command dispatch support.",
            )), 5000);
            pi.sendUserMessage(`/${AcmCommandContextCommand}`, {
                deliverAs: "followUp",
                expandPromptTemplates: true,
            });
        });
        try {
            return await pendingCommandContext;
        } finally {
            clearTimeout(timeout);
            pendingCommandContext = null;
            resolveCommandContext = undefined;
            rejectCommandContext = undefined;
        }
    }

    pi.registerCommand("acm", {
        description: "Toggle ACM or set it explicitly with /acm enable|disable",
        handler: async (args, ctx) => {
            const action = resolveAcmAction(args, acmEnabled);
            if (!action) {
                ctx.ui.notify("Usage: /acm [enable|disable]", "warning");
                return;
            }

            // Any command context serves later navigation; disabling drops deferred compaction.
            captureCommandContext(ctx);
            const nextEnabled = action === "enable";
            const stateChanged = nextEnabled !== acmEnabled;
            acmEnabled = nextEnabled;
            if (!nextEnabled) clearCompactRequest();

            // Effective changes persist and swap the tool loadout for the next model request.
            if (stateChanged) {
                persistAcmState();
                syncAcmTools();
            }
            ctx.ui.notify(`Agentic Context Management ${acmEnabled ? "enabled" : "disabled"}.`, "info");
        },
    });

    pi.registerCommand(AcmCommandContextCommand, {
        description: "Internal: acquire pi-context's session-bound command context",
        handler: async (_args, ctx) => captureCommandContext(ctx),
    });

    pi.on("session_start", (event, ctx) => {
        // Never carry command or pending-compaction handles across session boundaries;
        // context_compact reacquires the command context lazily.
        runtimeActive = true;
        commandCtx = null;
        clearCompactRequest();
        // Child sessions may also load pi-subagents and replace the process-global slot.
        subagentsService = getSubagentsService();

        const persistedState = ctx.sessionManager.getSessionState<AcmSessionState>(AcmSessionStateKey);
        const persistedEnabled = readAcmEnabled(persistedState);
        if (persistedEnabled !== undefined) {
            acmEnabled = persistedEnabled;
        } else {
            // Configuration initializes only new sessions; resumed legacy sessions default off.
            acmEnabled = isNewSessionStart(event.reason, ctx.sessionManager.getEntries())
                ? loadAcmConfig().autoEnable
                : false;
            persistAcmState();
        }
        syncAcmTools();
    });

    pi.on("session_tree", () => {
        // Tree navigation restores the loadout recorded in the target path's transcript,
        // which may predate the current ACM state (e.g. compacting to an anchor before /acm enable).
        syncAcmTools();
    });

    pi.on("session_shutdown", () => {
        // Invalidate deferred navigation work and pending acquisition before Pi tears down this runtime.
        runtimeActive = false;
        commandCtx = null;
        clearCompactRequest();
        subagentsService = undefined;
        rejectCommandContext?.(new Error("context_compact: session closed while acquiring command context."));
    });

    pi.registerTool({
        name: "context_checkpoint",
        label: "Context Checkpoint",
        description: ContextCheckpointDescription,
        parameters: ContextCheckpointParams,
        async execute(_id, params: Static<typeof ContextCheckpointParams>, _signal, _onUpdate, ctx) {
            const sm = ctx.sessionManager as SessionManager;

            const nameError = checkpointNameError(sm, params.name, compactRequest?.backupCheckpoint);
            if (nameError) throw new Error(nameError);

            let id = params.target ? resolveTargetId(sm, params.target) : undefined;

            if (!id) {
                // Auto-resolve: Find the last completed, interesting node to checkpoint.
                // Skip private entries, internal-only steps, and any in-flight tool batch (e.g.
                // codemode/exec running context_checkpoint before its toolResult is persisted)
                // so rolling back to the checkpoint never leaves an unanswered toolCall.
                const branch = sm.getBranch();
                const answeredToolCallIds = new Set<string>();
                for (const entry of branch) {
                    if (entry.type === "message" && entry.message.role === "toolResult") {
                        answeredToolCallIds.add(entry.message.toolCallId);
                    }
                }
                const incompleteCallIds = new Set<string>();
                for (const entry of branch) {
                    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
                    const callIds = entry.message.content
                        .filter((block): block is ToolCall => block.type === "toolCall")
                        .map((call) => call.id);
                    if (callIds.some((callId) => !answeredToolCallIds.has(callId))) {
                        for (const callId of callIds) incompleteCallIds.add(callId);
                    }
                }

                for (let i = branch.length - 1; i >= 0; i--) {
                    const entry = branch[i];

                    // Private continuation notices and bookkeeping are not useful timeline anchors.
                    if (entry.type === "custom" || entry.type === "label" ||
                        (entry.type === "custom_message" && entry.customType !== RetainedCompactOutputType)) continue;

                    // 1. Check ToolResults
                    if (entry.type === 'message' && entry.message.role === 'toolResult') {
                        const tr = entry.message as any;
                        if (isInternal(tr.toolName) || incompleteCallIds.has(tr.toolCallId)) continue;

                        // Public tool result from a completed step is a valid target
                        id = entry.id;
                        break;
                    }

                    // 2. Check Assistant messages for visibility and completion
                    if (entry.type === 'message' && entry.message.role === 'assistant') {
                        const m = entry.message;
                        const hasInternalTool = m.content.some(c => c.type === 'toolCall' && isInternal(c.name));
                        const hasUnansweredTool = m.content.some(c => c.type === 'toolCall' && !answeredToolCallIds.has(c.id));

                        if (hasInternalTool || hasUnansweredTool) continue;
                    }

                    id = entry.id;
                    break;
                }
                // Fallback to leaf if search failed
                if (!id) id = sm.getLeafId() ?? "";
            }

            // A Pi entry has one label. Keep existing recovery anchors intact.
            if (!sm.getEntry(id)) throw new Error(`Target ${id} was not found.`);
            const existing = sm.getLabel(id);
            if (existing) throw new Error(`Entry ${id} already has checkpoint '${existing}'.`);
            pi.setLabel(id, params.name);
            return {
                content: [{
                    type: "text",
                    text: `Created checkpoint '${params.name}' at ${id}.`
                }],
                details: {}
            };
        },
    });

    pi.registerTool({
        name: "context_timeline",
        label: "Context Timeline",
        description: ContextTimelineDescription,
        parameters: ContextTimelineParams,
        async execute(_id, params: Static<typeof ContextTimelineParams>, _signal, _onUpdate, ctx) {
            const sm = ctx.sessionManager as SessionManager;
            const branch = sm.getBranch();
            const currentLeafId = sm.getLeafId();
            const verbose = params.verbose ?? false;
            const limit = params.limit ?? 50;

            const backboneIds = new Set(branch.map((e) => e.id));
            const sequence: SessionEntry[] = [];

            // Index summaries with prepended output/store entries by their logical branch target.
            const stagedSummaries = new Map<string, SessionEntry[]>();
            const stagedSummaryIds = new Set<string>();
            for (const entry of sm.getEntries()) {
                if (entry.type !== "branch_summary" || backboneIds.has(entry.id)) continue;
                const targetId = (entry.details as { piContextTargetId?: string } | undefined)?.piContextTargetId;
                if (!targetId || targetId === entry.parentId || !backboneIds.has(targetId)) continue;
                const summaries = stagedSummaries.get(targetId) ?? [];
                summaries.push(entry);
                stagedSummaries.set(targetId, summaries);
                stagedSummaryIds.add(entry.id);
            }

            branch.forEach((entry) => {
                sequence.push(entry);

                // Preserve side-summary logic: Show branch summaries/compactions that are off-path
                const children = sm.getChildren(entry.id);
                children.forEach((child) => {
                    if ((child.type === "branch_summary" || child.type === "compaction") &&
                        !backboneIds.has(child.id) && !stagedSummaryIds.has(child.id)) {
                        sequence.push(child);
                    }
                });
                sequence.push(...(stagedSummaries.get(entry.id) ?? []));
            });

            const getMsgContent = (entry: SessionEntry): string => {
                if (entry.type === "branch_summary" || entry.type === "compaction") {
                    const e = entry;
                    return e.summary || "[No summary provided]";
                }
                if (entry.type === "label") {
                    return `checkpoint: ${entry.label}`;
                }
                if (entry.type === "custom_message" && entry.customType === RetainedCompactOutputType) {
                    return `(retained tool output · ~${formatTokens(estimateHistoryTokens(entry))} tokens)`;
                }

                if (entry.type === "message") {
                    const msg = entry.message;

                    if (msg.role === "toolResult") {
                        const tr = msg;
                        if (!verbose && isInternal(tr.toolName)) return "";

                        const extractText = (content: (TextContent | ImageContent)[]): string => {
                            return content
                                .map((p) => (p.type === "text" ? p.text : ""))
                                .join(" ")
                                .trim();
                        };

                        let resText = extractText(tr.content);
                        const details = tr.details as Record<string, unknown> | undefined;
                        if ((tr.toolName === "read" || tr.toolName === "edit") && details && "path" in details && typeof details.path === "string") {
                            resText = `${details.path}: ${resText}`;
                        }
                        return `(${tr.toolName}) ${resText}`;
                    }

                    if (msg.role === "bashExecution") {
                        return `[Bash] ${msg.command}`;
                    }

                    if (msg.role === "user" || msg.role === "assistant") {
                        let text = "";
                        if (typeof msg.content === "string") {
                            text = msg.content;
                        } else if (Array.isArray(msg.content)) {
                            text = msg.content
                                .map((p: any) => {
                                    if (typeof p === "object" && p !== null && "text" in p) return (p as TextContent).text;
                                    return "";
                                })
                                .join(" ")
                                .trim();
                        }

                        let toolCallsText = "";
                        if (msg.role === "assistant") {
                            const toolCalls = msg.content.filter((c): c is ToolCall => c.type === "toolCall");

                            toolCallsText = toolCalls
                                .filter((tc) => verbose || !isInternal(tc.name))
                                .map((tc) => `call: ${tc.name}(${JSON.stringify(tc.arguments)})`)
                                .join("; ");
                        }

                        return [text, toolCallsText].filter(Boolean).join(" ");
                    }
                }
                return "";
            };

            const isInteresting = (entry: SessionEntry): boolean => {
                // 1. HEAD and Root
                if (entry.id === currentLeafId) return true;
                if (branch.length > 0 && entry.id === branch[0].id) return true;

                // 2. Explicit checkpoints (labels) - only show the checkpointed node, not the label node itself
                if (sm.getLabel(entry.id)) return true;
                if (entry.type === 'label') return false; // Hide label nodes, they are redundant

                // 3. Structural Milestones (Summaries)
                if (entry.type === 'branch_summary' || entry.type === 'compaction') return true;
                if (entry.type === "custom_message" && entry.customType === RetainedCompactOutputType) return true;

                // 4. Branch Points (Forks)
                if (sm.getChildren(entry.id).length > 1) return true;

                // 5. Natural Milestones (User Messages) - This is the key auto-tagging mechanism
                if (entry.type === 'message' && entry.message.role === 'user') return true;

                return false;
            };

            const visibleSequenceIds = new Set<string>();
            sequence.forEach(e => {
                if (verbose || isInteresting(e)) {
                    visibleSequenceIds.add(e.id);
                }
            });

            let visibleEntries = sequence.filter(e => visibleSequenceIds.has(e.id));
            if (visibleEntries.length > limit) {
                const allowedIds = new Set(visibleEntries.slice(-limit).map(e => e.id));
                visibleSequenceIds.clear();
                allowedIds.forEach(id => visibleSequenceIds.add(id));
            }

            const lines: string[] = [];
            let hiddenEntries: SessionEntry[] = [];
            const flushHidden = () => {
                if (hiddenEntries.length) lines.push(`  :  ... (${describeHistoryInterval(hiddenEntries)}) ...`);
                hiddenEntries = [];
            };

            sequence.forEach((entry) => {
                if (!visibleSequenceIds.has(entry.id)) {
                    // Off-path summaries never contribute to active-path intervals.
                    if (backboneIds.has(entry.id) && entry.type !== "custom" && entry.type !== "label" &&
                        (entry.type !== "custom_message" || entry.customType === RetainedCompactOutputType)) hiddenEntries.push(entry);
                    return;
                }

                flushHidden();

                const isHead = entry.id === currentLeafId;
                const label = sm.getLabel(entry.id);
                const content = getMsgContent(entry).replace(/\s+/g, " ");

                let role = entry.type.toUpperCase();
                if (entry.type === "message") {
                    const m = entry.message;
                    role =
                        m.role === "assistant"
                            ? "AI"
                            : m.role === "user"
                                ? "USER"
                                : m.role === "bashExecution"
                                    ? "BASH"
                                    : "TOOL";
                } else if (entry.type === "branch_summary" || entry.type === "compaction") {
                    role = "SUMMARY";
                } else if (entry.type === "custom_message" && entry.customType === RetainedCompactOutputType) {
                    role = "TOOL";
                }

                // hide custom messages
                if (role === "CUSTOM_MESSAGE") {
                    return
                }

                const id = entry.id;
                const isRoot = branch.length > 0 && entry.id === branch[0].id;
                const stage = label ? parseCheckpointPhase(label)?.phase : undefined;
                const meta = [isRoot ? "ROOT" : null, isHead ? "HEAD" : null,
                    !backboneIds.has(id) ? "off-path" : null,
                    label ? `checkpoint: ${label}` : null,
                    stage ? `phase: ${stage}` : null].filter(Boolean).join(", ");

                const body = content.length > 100 ? content.slice(0, 100) + "..." : content;

                const marker = isHead ? "*" : (role === "USER" ? "•" : "|");

                lines.push(`${marker} ${id}${meta ? ` (${meta})` : ""} [${role}] ${body}`);
            });

            flushHidden();
            const hud = `Context: ${formatContextUsage(ctx.getContextUsage(), true)}`;

            return { content: [{ type: "text", text: hud + "\n" + (lines.join("\n") || "(Root Path Only)") }], details: {} };
        },
    });

    pi.registerTool({
        name: "context_compact",
        label: "Context Compact",
        description: ContextCompactDescription,
        parameters: ContextCompactParams,
        async execute(_id, params: Static<typeof ContextCompactParams>, _signal, _onUpdate, ctx) {
            // A nested tool call belongs to the outer assistant step, which can still be running.
            const request = findCompactRequest(ctx.sessionManager.getBranch(), _id);
            if (!request) {
                throw new Error("context_compact: cannot locate the requesting tool call in session history.");
            }
            // The tool is inactive while disabled, but a call already in flight can outlive /acm disable.
            if (!acmEnabled) {
                throw new Error("context_compact: agentic context management is disabled for this session.");
            }
            await ensureCommandContext();
            // Disable or session replacement can also land during acquisition.
            if (!runtimeActive || !acmEnabled || _signal?.aborted) {
                throw new Error("context_compact: cancelled before compaction started.");
            }

            const sm = ctx.sessionManager as SessionManager;
            if (compactRequest?.requestLeaf === request.requestLeaf) {
                compactRequest.invalidated = true;
                throw new Error("context_compact: only one compact request is allowed per step.");
            }
            // Validate before scheduling, and keep the original prompt head on the new path.
            const branch = sm.getBranch();
            const tid = anchorAfterInitialSystemMessage(branch, resolveTargetId(sm, params.target));
            if (!sm.getEntry(tid)) throw new Error(`context_compact: target ${params.target} was not found.`);
            const targetIndex = branch.findIndex((entry) => entry.id === tid);
            if (targetIndex < 0 || targetIndex >= branch.findIndex((entry) => entry.id === request.requestLeaf)) {
                throw new Error(`context_compact: target ${params.target} must precede this step on the active path.`);
            }
            const backupError = params.backupCheckpoint === undefined ? undefined : checkpointNameError(sm, params.backupCheckpoint);
            if (backupError) throw new Error(`context_compact: backupCheckpoint: ${backupError}`);
            compactRequest = {
                ...params, ...request, tid, toolCallId: _id,
                usageBeforeText: formatContextUsage(ctx.getContextUsage()),
            };

            return { content: [{ type: "text", text: "compact start" }], details: {} };
        },
    });

    pi.on("turn_end", async (event, ctx) => {
        const request = compactRequest;
        // The intentional stop can emit a second, empty turn_end. The sealed batch still owns the switch.
        if (!request || request.step) return;

        // Never stop the run on an interrupted, ambiguous, or superseded tool step.
        const cancel = (reason: string) => {
            clearCompactRequest();
            const message = `context_compact cancelled: ${reason}`;
            ctx.ui.notify(message, "warning");
            return { entries: [...event.entries, {
                type: "custom_message" as const, customType: PiContextCustomMessageType,
                content: wrapSystemNotification(`${message}\nContinue on the current path.`), display: false,
            }] };
        };
        if (ctx.signal?.aborted || event.outcome !== "completed" || event.messageEntryId !== request.requestLeaf) {
            return cancel("the requesting step did not complete normally.");
        }
        if (request.invalidated) return cancel("more than one compact request was made.");
        if (ctx.hasPendingMessages()) return cancel("new input is queued.");
        if (hasUnfinishedTools(event.toolResults)) return cancel("a nested tool was still running when its parent finished. Await all nested calls before retrying.");
        const output = collectCompactOutput(event, request.toolCallId, request.parentCallId);
        if (!output) return cancel("the requesting tool did not finish with a verifiable compact result.");

        // A parent abort and tree navigation can both stop background children. Let their
        // outcomes reach the original conversation before the model writes another handoff.
        const subagents = subagentsService;
        if (subagents?.hasRunning()) {
            const parentSignal = ctx.signal;
            const controller = new AbortController();
            request.subagentWait = controller;
            const signal = parentSignal ? AbortSignal.any([parentSignal, controller.signal]) : controller.signal;
            ctx.ui.notify("Compaction is waiting for running or queued subagents.", "info");
            try {
                await waitForSubagents(subagents, signal);
            } catch (error) {
                if (compactRequest !== request) return;
                return cancel(`waiting for subagents failed: ${error instanceof Error ? error.message : String(error)}`);
            }
            if (compactRequest !== request) return;
            return cancel(signal.aborted
                ? "the wait for background subagents was interrupted."
                : "subagents finished after the handoff was written. Collect their results before retrying with an updated summary.");
        }

        // Pi has already persisted the batch. Stop its next model request so tree navigation can run idle.
        request.step = {
            resultIds: new Set(event.toolResultEntryIds),
            backupId: event.toolResultEntryIds.at(-1) ?? event.messageEntryId,
            output,
        };
        ctx.abort();
    });

    pi.on("agent_end", async (_event, ctx) => {
        if (!compactRequest || !commandCtx) return;

        const sm = ctx.sessionManager as SessionManager;
        const requestedCompaction = compactRequest;
        const activeCommandCtx = commandCtx;
        clearCompactRequest();
        const step = requestedCompaction.step;
        if (!step) return;

        // `agent_end` is emitted before the core Agent is actually idle. If we
        // trigger a system notification inside this handler, pi still sees an
        // active stream and queues the message as steering; after
        // `agent_end` the loop has already stopped, so that queued message is not
        // drained. Defer navigation + continuation until the current run settles.
        setTimeout(async () => {
            try {
                if (!runtimeActive) return;
                await activeCommandCtx.waitForIdle();

                // Disabling ACM or replacing the session invalidates this deferred request.
                if (!runtimeActive || !acmEnabled || commandCtx !== activeCommandCtx) return;

                const branch = sm.getBranch();
                // Work admitted while the old run settled also belongs to the original branch.
                const advanced = activeCommandCtx.hasPendingMessages() || didConversationAdvance(branch, requestedCompaction.requestLeaf, step.resultIds);
                const blocker = subagentsService?.hasRunning() ? "background subagent work started before the branch switch."
                    : advanced ? "conversation advanced before compaction completed." : undefined;
                if (blocker) {
                    activeCommandCtx.ui.notify(`context_compact cancelled: ${blocker}`, "warning");
                    sendSystemNotification([
                        `context_compact cancelled: ${blocker}`,
                        "No compaction was applied; continue from the current path. If still useful, inspect timeline and retry with an updated summary.",
                    ].join("\n"));
                    return;
                }

                // Label the completed old path. An intervening checkpoint must not get overwritten.
                if (requestedCompaction.backupCheckpoint) {
                    const backupError = checkpointNameError(sm, requestedCompaction.backupCheckpoint);
                    if (backupError) throw new Error(`backupCheckpoint: ${backupError}`);
                    if (sm.getLabel(step.backupId)) throw new Error(`Entry ${step.backupId} already has a checkpoint.`);
                    pi.setLabel(step.backupId, requestedCompaction.backupCheckpoint);
                }
                const originalLeaf = sm.getLeafId()!;
                const backup = requestedCompaction.backupCheckpoint;
                const origin = backup ? `checkpoint: ${backup}` : originalLeaf;
                const summary = `(handoff summary from ${origin})\n${requestedCompaction.summary}`;

                // Copy task output and the codemode state delta as new entries. Preserve the old path
                // as the summary's source and as the live path until native navigation accepts the switch.
                const storeDelta = compactStoreDelta(branch, requestedCompaction.tid);
                let nid: string;
                try {
                    sm.branch(requestedCompaction.tid);
                    if (step.output.length) {
                        sm.appendCustomMessageEntry(RetainedCompactOutputType, [
                            { type: "text", text: "Output from tools that completed alongside context_compact. Their operations have already run." },
                            ...step.output,
                        ], false, { requestEntryId: requestedCompaction.requestLeaf });
                    }
                    if (storeDelta) sm.appendCustomEntry(CodemodeStoreEntryType, storeDelta);
                    const target = sm.getLeafId()!;
                    sm.branch(originalLeaf);
                    nid = sm.branchWithSummary(target, summary, { piContextTargetId: requestedCompaction.tid });
                } finally {
                    sm.branch(originalLeaf);
                }
                const navigation = await activeCommandCtx.navigateTree(nid, { summarize: false });
                if (!runtimeActive || !acmEnabled || commandCtx !== activeCommandCtx) return;
                if (navigation.cancelled) throw new Error("tree navigation was cancelled; the original path was retained.");

                const usageAfter = activeCommandCtx.getContextUsage();
                activeCommandCtx.ui.notify([
                    `Compacted to ${requestedCompaction.target}${requestedCompaction.target === requestedCompaction.tid ? "" : `(${requestedCompaction.tid})`}`,
                    `Context Usage: ${requestedCompaction.usageBeforeText} -> ${formatContextUsage(usageAfter)}`,
                    `Backup checkpoint created: ${requestedCompaction.backupCheckpoint || "none"}`,
                    `Summary: ${summary}`,
                ].join("\n"), "info");

                sendSystemNotification(
                    step.output.length
                        ? "context_compact complete. Read the retained tool output and handoff summary above. Continue with the remaining work without repeating completed tool operations."
                        : "context_compact complete. A handoff summary of your previous conversation path was injected above. Read it to understand your new state. Execute the Next Step from the summary",
                );
            } catch (err) {
                // A replaced session owns neither this failure notification nor its follow-up.
                if (!runtimeActive || commandCtx !== activeCommandCtx) return;

                const message = err instanceof Error ? err.message : String(err);
                activeCommandCtx.ui.notify(`context_compact failed: ${message}`, "error");
                sendSystemNotification([
                    `context_compact failed: ${message}`,
                    "Inspect the current path before retrying. A recoverable summary branch may have been created.",
                ].join("\n"));
            }
        }, 0);
    });
}
