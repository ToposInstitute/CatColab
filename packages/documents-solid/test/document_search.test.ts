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
        const [titleContains, setTitleContains] = createSignal("[2026]");
        const active = createDocumentSearchView(binder, () => ({ titleContains: titleContains() }));
        const deleted = createDocumentSearchView(binder, { titleContains: "", status: "deleted" });
        return { active, deleted, setTitleContains, dispose };
    });
    try {
        expect(root.active().map(({ ref }) => ref.id)).toEqual(["orders"]);
        expect(root.deleted().map(({ ref }) => ref.id)).toEqual(["other"]);
        root.setTitleContains("ORDERS");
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

        data.documents.orders = { ...data.documents.orders!, deletedAt: 5 };
        notify();
        expect(root.active()).toEqual([]);
        expect(root.deleted().map(({ ref }) => ref.id)).toEqual(["orders", "other"]);

        data.documents.orders = { ...data.documents.orders!, deletedAt: null };
        notify();
        expect(root.active()).toHaveLength(1);
    } finally {
        root.dispose();
    }
    expect(listeners.size).toBe(0);
});
