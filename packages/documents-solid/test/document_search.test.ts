import { createRoot, createSignal } from "solid-js";
import { expect, test } from "vitest";

import {
    createBinder,
    createInMemoryStore,
    type DocInfo,
    type MetaDocumentData,
} from "catcolab-documents";
import { createDocumentSearchView } from "../src";

test("title search follows queries and catalog changes and cleans up", () => {
    const doc: DocInfo = {
        theory: null,
        currentSnapshot: 0,
        snapshots: {},
        name: "Orders [2026]",
        typeName: "model",
        createdAt: 1,
        deletedAt: null,
        dependsOn: [],
        usedBy: [],
        currentSnapshotUpdatedAt: 2,
        permissions: [{ user: null, level: "Read" }],
    };
    const data: MetaDocumentData = {
        profile: { username: null, displayName: null },
        knownUsers: {},
        documents: {
            orders: doc,
            conversation: {
                ...doc,
                name: "Followup",
                typeName: "llmconversation",
                currentSnapshotUpdatedAt: 3,
            },
            other: {
                ...doc,
                name: "Orders 2025",
                deletedAt: 3,
            },
        },
    };
    const listeners = new Set<() => void>();
    const binder = createBinder({
        ...createInMemoryStore(),
        meta: {
            data: () => data,
            onChange(callback) {
                listeners.add(callback);
                return () => listeners.delete(callback);
            },
        },
    });
    const notify = () => {
        for (const callback of listeners) {
            callback();
        }
    };
    const root = createRoot((dispose) => {
        const [query, setQuery] = createSignal("[2026]");
        const active = createDocumentSearchView(binder, () => ({ titleContains: query() }));
        const deleted = createDocumentSearchView(binder, { status: "deleted" });
        const recent = createDocumentSearchView(binder, {});
        return { active, deleted, recent, setQuery, dispose };
    });
    try {
        expect(root.active().map(({ ref }) => ref.id)).toEqual(["orders"]);
        expect(root.deleted().map(({ ref }) => ref.id)).toEqual(["other"]);
        expect(root.recent().map(({ ref }) => ref.id)).toEqual(["conversation", "orders"]);
        root.setQuery("  ORDERS  ");
        expect(root.active()).toHaveLength(1);

        data.documents.orders = {
            ...doc,
            name: "Orders updated",
            currentSnapshotUpdatedAt: 4,
            permissions: [{ user: "owner", level: "Own" }],
        };
        notify();
        expect(root.active()[0]).toMatchObject({
            name: "Orders updated",
            currentSnapshotUpdatedAt: 4,
            permissions: [{ user: "owner", level: "Own" }],
        });

        expect(root.recent().map(({ ref }) => ref.id)).toEqual(["orders", "conversation"]);

        data.documents.orders = { ...data.documents.orders!, deletedAt: 1 };
        notify();
        expect(root.active()).toEqual([]);
        expect(root.deleted().map(({ ref }) => ref.id)).toEqual(["other", "orders"]);

        data.documents.orders = { ...data.documents.orders!, deletedAt: null };
        notify();
        expect(root.active()).toHaveLength(1);
    } finally {
        root.dispose();
    }
    expect(listeners.size).toBe(0);
});
