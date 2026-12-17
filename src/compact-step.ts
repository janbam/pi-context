import type { SessionEntry, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { isContextTool } from "./utils.js";

/** Identify the persisted assistant call owning a direct or nested compact request. */
export function findCompactRequest(branch: readonly SessionEntry[], toolCallId: string) {
    for (let index = branch.length - 1; index >= 0; index--) {
        const entry = branch[index];
        if (entry.type !== "message" || entry.message.role !== "assistant") continue;
        for (const call of entry.message.content) {
            if (call.type !== "toolCall") continue;
            if (call.name === "context_compact" && call.id === toolCallId) {
                return { requestLeaf: entry.id, parentCallId: undefined };
            }
            // Pi adds a numeric suffix per nesting level. Parent IDs can contain slashes.
            if (toolCallId.startsWith(`${call.id}/`) && /^\d+(\/\d+)*$/.test(toolCallId.slice(call.id.length + 1))) {
                return { requestLeaf: entry.id, parentCallId: call.id };
            }
        }
    }
}

/** Detect unjoined host work even when its parent tool returned a successful result. */
export function hasUnfinishedTools(results: TurnEndEvent["toolResults"]): boolean {
    return results.some((result) => {
        if (result.nestedCalls?.calls.some((call) => call.status === "unfinished")) return true;

        // Codemode closes the script VM and signals abandoned calls without joining their host promises.
        const details = result.details;
        return result.toolName === "codemode" && typeof details === "object" && details !== null &&
            "calls" in details && Array.isArray(details.calls) &&
            details.calls.some((call) => call?.status === "running" || call?.status === "cancelled");
    });
}

/** Verify the request completed and collect the batch output that belongs on the new branch. */
export function collectCompactOutput(event: TurnEndEvent, toolCallId: string, parentCallId?: string) {
    // Verify a nested request against its containing result even if the script caught an error.
    const result = event.toolResults.find((result) => result.toolCallId === (parentCallId ?? toolCallId));
    if (!result || result.isError) return undefined;
    if (parentCallId) {
        const compacts = result.nestedCalls?.calls.filter((call) => call.name === "context_compact");
        if (compacts?.length !== 1 || compacts[0].id !== toolCallId || compacts[0].status !== "ok") return undefined;
    } else if (result.toolName !== "context_compact") {
        return undefined;
    }

    // Embed output without duplicating tool executions, usage records, or codemode script source.
    const calls = event.message.role === "assistant" ? event.message.content.filter((block) => block.type === "toolCall") : [];
    const output: (TextContent | ImageContent)[] = [];
    for (const item of event.toolResults) {
        if (isContextTool(item.toolName)) continue;
        const call = calls.find((call) => call.id === item.toolCallId);
        const args = item.toolName !== "codemode" && call ? ` ${JSON.stringify(call.arguments).slice(0, 300)}` : "";
        output.push({ type: "text", text: `\n[${item.toolName}${args}]${item.isError ? " (error)" : ""}\n` }, ...item.content);
    }
    return output;
}

/** Pi's branch-local codemode store entry type. */
export const CodemodeStoreEntryType = "codemode-store";

/** Replay store updates using Pi's delete-before-set semantics and branch ancestry. */
function readStore(entries: readonly SessionEntry[]): Map<string, unknown> {
    const store = new Map<string, unknown>();
    for (const entry of entries) {
        if (entry.type !== "custom" || entry.customType !== CodemodeStoreEntryType) continue;
        const data = entry.data;
        if (typeof data !== "object" || data === null || !("set" in data) || !("delete" in data) ||
            typeof data.set !== "object" || data.set === null ||
            !Array.isArray(data.delete) || !data.delete.every((key: unknown) => typeof key === "string")) continue;
        for (const key of data.delete) store.delete(key);
        for (const [key, value] of Object.entries(data.set)) store.set(key, value);
    }
    return store;
}

/** Carry only the net store change relative to the branch target. */
export function compactStoreDelta(branch: readonly SessionEntry[], targetId: string) {
    const prefix = readStore(branch.slice(0, branch.findIndex((entry) => entry.id === targetId) + 1));
    const current = readStore(branch);
    const updates = [...current].filter(([key, value]) => !prefix.has(key) || !Object.is(prefix.get(key), value));
    const deleted = [...prefix.keys()].filter((key) => !current.has(key));
    if (updates.length || deleted.length) return { set: Object.fromEntries(updates), delete: deleted };
}
