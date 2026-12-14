import { createRoot, createSignal } from "solid-js";
import { describe, expect, test, vi } from "vitest";

import {
    createBinder,
    createInMemoryStore,
    type DocInfo,
    type MetaDocument,
    type MetaDocumentData,
    type RelatedDocumentsParams,
} from "catcolab-documents";
import { createDocumentSearchView } from "../src";

const origin = { id: "origin", version: null };
const other = { id: "other", version: null };
const relatedId = "00000000-0000-0000-0000-000000000000";
const relation = { refId: new Uint8Array(16), relationType: "instance-of" };

function documentInfo(name: string): DocInfo {
    return {
        name,
        typeName: "model",
        createdAt: 0,
        deletedAt: null,
        theory: null,
        permissions: [],
        currentSnapshotUpdatedAt: 0,
        currentSnapshot: 0,
        snapshots: {},
        dependsOn: [],
        usedBy: [],
    };
}

function fixture() {
    const listeners = new Set<() => void>();
    const data: MetaDocumentData = {
        profile: { username: null, displayName: null },
        knownUsers: {},
        documents: {
            [origin.id]: { ...documentInfo("Origin"), usedBy: [relation] },
            [other.id]: { ...documentInfo("Other"), usedBy: [relation] },
            [relatedId]: documentInfo("Related"),
        },
    };
    const subscribe = vi.fn<MetaDocument["onChange"]>((callback) => {
        listeners.add(callback);
        return () => {
            listeners.delete(callback);
        };
    });
    return {
        binder: createBinder({
            ...createInMemoryStore(),
            meta: { data: () => data, onChange: subscribe },
        }),
        data,
        subscribe,
        listeners,
        notify() {
            for (const callback of listeners) {
                callback();
            }
        },
    };
}

describe("Solid document search with relations", () => {
    test("updates for ref and option changes without resubscribing", () => {
        const { binder, data, subscribe, listeners, notify } = fixture();
        const owner = createRoot((dispose) => {
            const [relatedTo, setRelatedTo] = createSignal<RelatedDocumentsParams>({
                docRef: other,
                direction: "both",
            });
            const view = createDocumentSearchView(binder, () => ({ relatedTo: relatedTo() }));
            return { view, setRelatedTo, dispose };
        });
        try {
            expect(owner.view()).toHaveLength(1);
            owner.setRelatedTo({ docRef: { id: "missing", version: null }, direction: "both" });
            expect(owner.view()).toEqual([]);
            owner.setRelatedTo({ docRef: origin, direction: "both" });
            expect(owner.view()).toHaveLength(1);
            data.documents[relatedId] = documentInfo("Renamed");
            notify();
            expect(owner.view().map(({ name }) => name)).toEqual(["Renamed"]);
            owner.setRelatedTo({ docRef: origin, direction: "depends-on" });
            expect(owner.view()).toEqual([]);
            expect(subscribe).toHaveBeenCalledOnce();
            expect(listeners.size).toBe(1);
        } finally {
            owner.dispose();
        }
        expect(listeners.size).toBe(0);
    });
});
