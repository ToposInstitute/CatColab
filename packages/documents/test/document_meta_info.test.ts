import { SimpleSchema } from "catcolab-logics/simple-schema";
import { parse as uuidParse } from "uuid";
import { describe, expect, test, vi } from "vitest";

import {
    createBinder,
    createInMemoryStore,
    type DocInfo,
    type MetaDocumentData,
} from "catcolab-documents";

async function fixture() {
    const binder = createBinder();
    const notebook = await binder.createNotebook(SimpleSchema, { title: "Schema" });
    const result = await binder.createInstance(notebook, { title: "Instance" });
    if (result.tag === "Err") {
        throw new Error("Expected instance");
    }
    const instance = result.content;
    const conversation = await binder.createLLMConversation(instance, "test", {
        title: "Conversation",
    });
    return { binder, notebook, instance, conversation };
}

function documentInfo(name: string): DocInfo {
    return {
        name,
        typeName: "model",
        createdAt: 123,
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

describe("document meta info", () => {
    test("queries only one hop in either direction and filters links", async () => {
        const { binder, notebook, instance, conversation } = await fixture();
        const children = binder.searchDocuments({
            titleContains: "  INSTANCE ",
            relatedTo: { docRef: notebook.ref, direction: "both" },
        });
        expect(children).toEqual([
            expect.objectContaining({
                ref: { id: instance.ref.id, version: null },
                typeName: "instance",
                name: "Instance",
                matchedLinkTypes: ["instance-of"],
            }),
        ]);
        expect(
            binder.searchDocuments({
                titleContains: "Conversation",
                relatedTo: { docRef: notebook.ref, direction: "both" },
            }),
        ).toEqual([]);
        expect(
            binder.searchDocuments({
                relatedTo: { docRef: notebook.ref, direction: "depends-on" },
            }),
        ).toEqual([]);
        expect(
            binder
                .searchDocuments({
                    relatedTo: { docRef: instance.ref, direction: "depends-on" },
                })
                .map(({ ref }) => ref),
        ).toEqual([notebook.ref]);
        expect(
            binder
                .searchDocuments({
                    relatedTo: { docRef: instance.ref, direction: "used-by" },
                })
                .map(({ ref }) => ref),
        ).toEqual([conversation.ref]);
        expect(
            binder
                .searchDocuments({
                    relatedTo: { docRef: conversation.ref, direction: "depends-on" },
                })
                .map(({ ref }) => ref),
        ).toEqual([instance.ref]);
        expect(
            binder.searchDocuments({
                relatedTo: { docRef: instance.ref, direction: "both", linkTypes: [] },
            }),
        ).toEqual([]);
        expect(
            binder
                .searchDocuments({
                    relatedTo: {
                        docRef: instance.ref,
                        direction: "both",
                        linkTypes: ["instance-of"],
                    },
                })
                .map(({ ref }) => ref),
        ).toEqual([notebook.ref]);
    });

    test("subscribes to metadata changes across documents", async () => {
        const { binder, notebook, instance } = await fixture();
        const listener = vi.fn<() => void>();
        const stop = binder.meta.onChange(listener);
        expect(listener).not.toHaveBeenCalled();
        notebook.update({ title: "Renamed schema" });
        instance.update({ title: "Renamed instance" });
        expect(listener).toHaveBeenCalledTimes(2);
        stop();
        notebook.update({ title: "Unsubscribed" });
        expect(listener).toHaveBeenCalledTimes(2);
    });

    test("filters missing, deleted, unknown, duplicate, and self relations", async () => {
        const store = createInMemoryStore();
        let snapshot = store.meta.data();
        const binder = createBinder({
            ...store,
            meta: { data: () => snapshot, onChange: () => () => {} },
        });
        const origin = await binder.createNotebook(SimpleSchema, { title: "Origin" });
        const target = await binder.createNotebook(SimpleSchema, { title: "Target" });
        const deleted = await binder.createNotebook(SimpleSchema, { title: "Deleted" });
        const relation = (id: string, relationType = "instance-of") => ({
            refId: uuidParse(id),
            relationType,
        });
        const data: MetaDocumentData = {
            profile: { username: null, displayName: null },
            knownUsers: {},
            documents: {
                [origin.ref.id]: {
                    ...documentInfo("Origin"),
                    dependsOn: [
                        relation(target.ref.id),
                        relation(origin.ref.id),
                        relation(crypto.randomUUID()),
                        relation(deleted.ref.id),
                    ],
                    usedBy: [
                        relation(target.ref.id),
                        relation(target.ref.id, "instantiation"),
                        relation(deleted.ref.id, "unknown"),
                    ],
                },
                [target.ref.id]: documentInfo("Target"),
                [deleted.ref.id]: {
                    ...documentInfo("Deleted"),
                    deletedAt: 456,
                },
            },
        };
        snapshot = data;
        const relatedTo = { docRef: origin.ref, direction: "both" } as const;
        expect(binder.searchDocuments({ relatedTo })).toEqual([
            expect.objectContaining({
                ref: { id: target.ref.id, version: null },
                typeName: "model",
                name: "Target",
                createdAt: 123,
                matchedLinkTypes: ["instance-of", "instantiation"],
            }),
        ]);
        expect(
            binder.searchDocuments({ relatedTo, status: "deleted" }).map(({ ref }) => ref),
        ).toEqual([deleted.ref]);
        data.documents[deleted.ref.id]!.deletedAt = null;
        expect(
            binder.searchDocuments({
                relatedTo: { ...relatedTo, linkTypes: ["instance-of"] },
            }),
        ).toHaveLength(2);
        expect(
            binder.searchDocuments({
                relatedTo: { ...relatedTo, linkTypes: ["llmconversation-of"] },
            }),
        ).toEqual([]);
        data.documents[origin.ref.id]!.dependsOn = [];
        data.documents[origin.ref.id]!.usedBy = [];
        expect(binder.searchDocuments({ relatedTo })).toEqual([]);
    });
});
