import type { ModelDocument } from "catcolab-document-methods";
import type { Document } from "catcolab-document-types";
import {
    documentLinks,
    documentRefsEqual,
    fromStableRef,
    type DocumentRef,
    type DocumentStore,
} from "../document-store";
import type { Issue, Result } from "../result";
import type { DeepReadonly } from "../util/deep-readonly";
import { createSubscriptionScope } from "../util/subscription-scope";

function instantiationCycle(titles: readonly string[]): Issue {
    const cycle = [...titles, titles[0]!].map((title) => JSON.stringify(title)).join(" → ");
    return {
        message:
            `Instantiation cycle detected: ${cycle}. ` +
            "A notebook cannot instantiate itself, directly or indirectly. " +
            "To fix, remove one of the instantiations in this chain.",
    };
}

/** Given a root ref and a resolution callback, obtain the vertices of the graph
    of dependencies of document snapshots. If `issues` is empty then the
    depencies have been topologically ordered. */
export async function getModelDependencySnapshotsFromRef(
    root: DocumentRef,
    loadDocument: (ref: DocumentRef) => Promise<Result<DeepReadonly<Document>>>,
): Promise<{
    documents: readonly {
        readonly ref: DocumentRef;
        readonly document: DeepReadonly<ModelDocument>;
    }[];
    issues: readonly Issue[];
}> {
    // basically standard topological sort but tolerant to cycles
    const documents: { ref: DocumentRef; document: DeepReadonly<ModelDocument> }[] = [];
    const issues: Issue[] = [];
    const visited: DocumentRef[] = [];
    const active: { ref: DocumentRef; title: string }[] = [];

    async function visit(ref: DocumentRef): Promise<void> {
        const cycleStart = active.findIndex((entry) => documentRefsEqual(entry.ref, ref));
        if (cycleStart !== -1) {
            const titles = active.slice(cycleStart).map((entry) => entry.title);
            issues.push(instantiationCycle(titles));
            return;
        }
        if (visited.some((other) => documentRefsEqual(other, ref))) {
            return;
        }
        visited.push(ref);

        const result = await loadDocument(ref);
        if (result.tag === "Err") {
            issues.push(...result.content);
            return;
        }
        const document = result.content;
        if (document.type !== "model") {
            issues.push({
                message: `Expected a model document, found ${document.type} "${document.name}"`,
            });
            return;
        }

        active.push({ ref, title: document.name });
        for (const link of documentLinks(document)) {
            await visit(fromStableRef(link));
        }
        active.pop();
        documents.push({ ref, document });
    }

    await visit(root);
    return { documents, issues };
}

export function subscribeToModelChanges<Handle>(
    store: DocumentStore<Handle>,
    rootHandle: Handle,
    callback: () => void,
): () => void {
    let subscriptions = createSubscriptionScope();
    let walking = false;
    let dirty = false;
    let stopped = false;

    function onChange(): void {
        if (stopped) {
            return;
        }
        dirty = true;
        try {
            callback();
        } finally {
            if (!walking && !stopped) {
                void subscribe();
            }
        }
    }

    async function subscribe(): Promise<void> {
        walking = true;
        try {
            do {
                if (stopped) {
                    return;
                }
                dirty = false;
                subscriptions.dispose();
                subscriptions = createSubscriptionScope();
                const root = store.getDocumentRef(rootHandle);
                subscriptions.track(store.subscribe(rootHandle, onChange));

                async function loadDocument(
                    ref: DocumentRef,
                ): Promise<Result<DeepReadonly<Document>>> {
                    if (stopped) {
                        return { tag: "Err", content: [] };
                    }
                    if (documentRefsEqual(ref, root)) {
                        return { tag: "Ok", content: store.getDocumentSnapshot(rootHandle) };
                    }
                    const result = await store.getHandle(ref);
                    if (result.tag === "Err") {
                        return result;
                    }
                    if (stopped) {
                        return { tag: "Err", content: [] };
                    }
                    subscriptions.track(store.subscribe(result.content, onChange));
                    return { tag: "Ok", content: store.getDocumentSnapshot(result.content) };
                }

                await getModelDependencySnapshotsFromRef(root, loadDocument);
            } while (dirty);
        } finally {
            walking = false;
        }
    }

    function stop(): void {
        stopped = true;
        subscriptions.dispose();
    }

    void subscribe();
    return stop;
}
