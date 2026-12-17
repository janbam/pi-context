/** Shared service slot published by pi-subagents, including when Pi loads it directly from source. */
const SubagentsServiceKey = Symbol.for("@gotgenes/pi-subagents:service");

/** Portion of the pi-subagents service used to coordinate compaction with its scheduler. */
export interface SubagentsService {
    hasRunning(): boolean;
    waitForAll(): Promise<void>;
}

/** Discover the scheduler at session startup, before a child can publish its own service. */
export function getSubagentsService(): SubagentsService | undefined {
    const service = (globalThis as Record<symbol, Partial<SubagentsService> | undefined>)[SubagentsServiceKey];
    if (typeof service?.hasRunning === "function" && typeof service.waitForAll === "function") {
        return service as SubagentsService;
    }
}

/** Wait for the scheduler to drain, or release the boundary on an external parent interrupt. */
export async function waitForSubagents(service: SubagentsService, signal?: AbortSignal): Promise<void> {
    if (!signal) return service.waitForAll();
    if (signal.aborted) return;

    // The interrupt releases this wait. The scheduler retains ownership of its child work.
    const listener = new AbortController();
    const interrupted = new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true, signal: listener.signal });
    });
    try {
        await Promise.race([service.waitForAll(), interrupted]);
    } finally {
        listener.abort();
    }
}
