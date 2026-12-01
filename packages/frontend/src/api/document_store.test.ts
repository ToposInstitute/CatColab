// @vitest-environment happy-dom
// The happy-dom environment makes solid-js resolve to its reactive client
// build, which the reactive projection tests depend on.
import { mark, spans, splice, splitBlock } from "@automerge/automerge";
import { Repo } from "@automerge/automerge-repo";
import type { UserState } from "catcolab-api/src/user_state";
import { createDocumentDataView, createInstanceValidationView } from "catcolab-documents-solid";
import { SimpleOlog, Type } from "catcolab-logics/simple-olog";
import { createRenderEffect, createRoot } from "solid-js";
import { parse as uuidParse } from "uuid";
import { describe, expect, test } from "vitest";

import {
    Instance as LegacyInstance,
    Model,
    type ModelDocument,
    Nb,
} from "catcolab-document-methods";
import { createBinder, defineShape, type InstanceDocument, RichText } from "catcolab-documents";
import { makeLiveDoc } from "./document";
import { createApiDocumentStore } from "./document_store";
import type { Api } from "./types";

const schemaRef = crypto.randomUUID();
const instanceRef = crypto.randomUUID();
const server = "test.catcolab.org";

function createFixture() {
    const repo = new Repo();
    const schemaAutomergeHandle = repo.create(Model.newModelDocument({ theory: "simple-olog" }));
    const instanceAutomergeHandle = repo.create(
        LegacyInstance.newInstanceDocument({
            _id: schemaRef,
            _version: null,
            _server: server,
        }),
    );
    const instanceLiveDoc = makeLiveDoc<InstanceDocument>(instanceAutomergeHandle);

    // A user state whose relations record the instance and the schema as
    // depending on each other, the way the backend computes relations.
    // The unknown relation type is not a link type: it must be dropped.
    const userState = {
        documents: {
            [schemaRef]: {
                usedBy: [
                    { refId: uuidParse(instanceRef), relationType: "instance-of" },
                    { refId: uuidParse(instanceRef), relationType: "not-a-link" },
                ],
                deletedAt: null,
            },
            [instanceRef]: {
                usedBy: [],
                dependsOn: [{ refId: uuidParse(schemaRef), relationType: "instance-of" }],
                deletedAt: null,
            },
        },
    } as unknown as UserState;

    const api = {
        serverHost: server,
        async getDocHandle(refId: string) {
            if (refId === schemaRef) {
                return schemaAutomergeHandle;
            }
            if (refId === instanceRef) {
                return instanceAutomergeHandle;
            }
            throw new Error(`Unknown document ref: ${refId}`);
        },
    } as unknown as Api;
    const store = createApiDocumentStore(api, userState);

    return {
        repo,
        binder: createBinder(store),
        instanceAutomergeHandle,
        instanceLiveDoc,
        schemaAutomergeHandle,
        store,
    };
}

async function createFixtureWithSchema() {
    const fixture = createFixture();
    const schema = await fixture.binder.loadNotebookFromRef(SimpleOlog, {
        id: schemaRef,
        version: null,
        server,
    });
    expect(schema.tag).toBe("Ok");
    if (schema.tag !== "Ok") {
        throw new Error("expected schema to load");
    }

    return { ...fixture, schema: schema.content };
}

describe("API document store", () => {
    test("binds instance mutations to existing Automerge handles", async () => {
        const { binder, instanceLiveDoc, schema } = await createFixtureWithSchema();
        schema.add(Type, { label: "Person" });

        const instance = await binder.loadInstanceFromRef(schema, {
            id: instanceRef,
            version: null,
            server,
        });
        expect(instance.tag).toBe("Ok");
        if (instance.tag !== "Ok") {
            throw new Error("expected instance to load");
        }

        const validation = await instance.content.validate();
        expect(validation.issues).toEqual([]);
        const table = validation.tables.find((table) => table.label === "Person");
        expect(table).toBeDefined();
        if (!table) {
            throw new Error("expected entity table");
        }
        const added = await instance.content.addRow(table);
        expect(added.tag).toBe("Ok");
        // Tables are stored as a record keyed by the schema entity's UUID,
        // each with its rows keyed by row UUID alongside an ordering.
        expect(Object.keys(instanceLiveDoc.doc.tables)).toHaveLength(1);
        const storedTable = instanceLiveDoc.doc.tables[table.id];
        expect(storedTable?.rowOrder).toHaveLength(1);
        expect(Object.keys(storedTable?.rows ?? {})).toHaveLength(1);
    });

    test("instance views refresh after committing an unchanged schema draft", async () => {
        const { binder, schema, store, schemaAutomergeHandle } = await createFixtureWithSchema();
        schema.add(Type, { label: "Person" });
        const result = await binder.loadInstanceFromRef(schema, {
            id: instanceRef,
            version: null,
            server,
        });
        if (result.tag !== "Ok") {
            throw new Error("expected instance to load");
        }
        const instance = result.content;
        const table = (await instance.validate()).tables[0];
        if (!table) {
            throw new Error("expected entity table");
        }
        const row = await instance.addRow(table);
        if (row.tag !== "Ok") {
            throw new Error("expected row to be added");
        }
        const { validation, dispose } = createRoot((dispose) => ({
            validation: createInstanceValidationView(instance),
            dispose,
        }));
        try {
            await expect.poll(() => validation()?.tables[0]?.rows.length).toBe(1);
            const before = store.getDocumentSnapshot(schema.handle);
            const rootBefore = schemaAutomergeHandle.doc();
            const schemaDraft = store.createDraft(schema.handle);
            const instanceDraft = store.createDraft(instance.handle);
            store.changeDocument(instanceDraft, (document) => {
                const stored = document as InstanceDocument;
                delete stored.tables[table.id]!.rows[row.content.id];
                stored.tables[table.id]!.rowOrder = [];
            });

            // LLM transactions merge the schema even when only instance rows changed.
            store.commitDraft(schema.handle, schemaDraft);
            expect(schemaAutomergeHandle.doc()).not.toBe(rootBefore);
            expect(store.getDocumentSnapshot(schema.handle)).toBe(before);
            store.commitDraft(instance.handle, instanceDraft);
            await expect.poll(() => validation()?.tables[0]?.rows.length).toBe(0);
        } finally {
            dispose();
        }
    });

    test("document snapshots apply map key deletions", async () => {
        const { binder, schema, store } = await createFixtureWithSchema();
        schema.add(Type, { label: "Person" });

        const instance = await binder.loadInstanceFromRef(schema, {
            id: instanceRef,
            version: null,
            server,
        });
        if (instance.tag !== "Ok") {
            throw new Error("expected instance to load");
        }
        const table = (await instance.content.validate()).tables[0];
        if (!table) {
            throw new Error("expected entity table");
        }
        const added = await instance.content.addRow(table);
        if (added.tag !== "Ok") {
            throw new Error("expected row to be added");
        }

        const before = store.getDocumentSnapshot(instance.content.handle) as InstanceDocument;
        expect(Object.keys(before.tables[table.id]?.rows ?? {})).toEqual([added.content.id]);

        instance.content.deleteRow(table.id, added.content.id);
        const after = store.getDocumentSnapshot(instance.content.handle) as InstanceDocument;
        expect(after.tables[table.id]?.rows).toEqual({});
        expect(after.tables[table.id]?.rowOrder).toEqual([]);
        expect(Object.keys(before.tables[table.id]?.rows ?? {})).toEqual([added.content.id]);
    });

    test("rejects a document with the wrong type", async () => {
        const { binder, schema } = await createFixtureWithSchema();

        const wrongType = await binder.loadInstanceFromRef(schema, {
            id: schemaRef,
            version: null,
            server,
        });

        expect(wrongType).toMatchObject({ tag: "Err", content: [{ path: ["type"] }] });
    });

    test("rejects instances of unsupported schema shapes", async () => {
        const { binder } = createFixture();

        const unsupportedSchema = await binder.loadNotebookFromRef(
            defineShape({ theory: "simple-olog" }),
            { id: schemaRef, version: null, server },
        );
        expect(unsupportedSchema.tag).toBe("Ok");
        if (unsupportedSchema.tag === "Err") {
            throw new Error("expected unsupported schema to load as a notebook");
        }
        const unsupported = await binder.loadInstanceFromRef(unsupportedSchema.content, {
            id: instanceRef,
            version: null,
            server,
        });
        expect(unsupported).toMatchObject({ tag: "Err" });
    });

    test("document views are reactive projections", async () => {
        const { schema, store } = await createFixtureWithSchema();

        const handle = await store.getHandle({ id: schemaRef, version: null });
        expect(handle.tag).toBe("Ok");
        if (handle.tag === "Err") {
            throw new Error("expected local ref to resolve");
        }

        const names: string[] = [];
        const dispose = createRoot((dispose) => {
            const data = createDocumentDataView(() => schema);
            createRenderEffect(() => {
                names.push(data().name);
            });
            return dispose;
        });

        try {
            store.changeDocument(handle.content, (doc) => {
                doc.name = "Renamed";
            });
        } finally {
            dispose();
        }

        expect(names).toEqual(["", "Renamed"]);
        expect(schema.title).toBe("Renamed");
    });

    test("document snapshots tolerate rich text block markers", async () => {
        const { schemaAutomergeHandle, store } = createFixture();

        // The ProseMirror integration stores paragraphs as block markers
        // inside the Automerge text of a rich text cell.
        const cell = Nb.newRichTextCell();
        schemaAutomergeHandle.change((doc) => {
            doc.notebook.cellContents[cell.id] = cell;
            doc.notebook.cellOrder.push(cell.id);
            const path = ["notebook", "cellContents", cell.id, "content"];
            splitBlock(doc, path, 0, { type: "paragraph", parents: [], attrs: {} });
            splice(doc, path, 1, 0, "Hello");
        });

        const local = await store.getHandle({ id: schemaRef, version: null });
        expect(local.tag).toBe("Ok");
        if (local.tag === "Err") {
            throw new Error("expected local ref to resolve");
        }
        const view = store.getDocumentSnapshot(local.content) as ModelDocument;
        expect(view.notebook.cellContents[cell.id]?.content).toContain("Hello");

        schemaAutomergeHandle.change((doc) => {
            const path = ["notebook", "cellContents", cell.id, "content"];
            splitBlock(doc, path, 6, { type: "paragraph", parents: [], attrs: {} });
            splice(doc, path, 7, 0, "World");
        });
        const updated = store.getDocumentSnapshot(local.content) as ModelDocument;
        expect(updated.notebook.cellContents[cell.id]?.content).toContain("World");
        expect(view.notebook.cellContents[cell.id]?.content).not.toContain("World");
    });

    test("duplicates rich text marks and blocks into independent cells", async () => {
        const { schema, schemaAutomergeHandle } = await createFixtureWithSchema();
        const source = schema.add(RichText, { content: "" });
        const following = schema.add(Type, { label: "Following" });
        const pathFor = (id: string) => ["notebook", "cellContents", id, "content"];
        const sourcePath = pathFor(source.id);

        schemaAutomergeHandle.change((doc) => {
            splitBlock(doc, sourcePath, 0, { type: "heading", attrs: { level: 2 } });
            splice(doc, sourcePath, 1, 0, "Hello");
            mark(doc, sourcePath, { start: 1, end: 6, expand: "both" }, "bold", true);
        });

        const original = spans(schemaAutomergeHandle.doc(), sourcePath);
        expect(original.map((span) => span.type)).toEqual(["block", "text"]);
        expect(original[1]).toMatchObject({ value: "Hello", marks: { bold: true } });
        const copy = schema.duplicate(source);
        if (!copy) {
            throw new Error("expected rich text copy");
        }
        const copyId = copy.id;
        expect(copyId).not.toBe(source.id);
        expect(schemaAutomergeHandle.doc().notebook.cellOrder).toEqual([
            source.id,
            copyId,
            following.id,
        ]);
        const copyPath = pathFor(copyId);
        expect(spans(schemaAutomergeHandle.doc(), copyPath)).toEqual(original);

        schemaAutomergeHandle.change((doc) => splice(doc, copyPath, 6, 0, "!"));
        expect(spans(schemaAutomergeHandle.doc(), sourcePath)).toEqual(original);
        const editedCopy = spans(schemaAutomergeHandle.doc(), copyPath);
        expect(editedCopy[1]).toMatchObject({ value: "Hello!" });

        schemaAutomergeHandle.change((doc) => splice(doc, sourcePath, 1, 5, "Goodbye"));
        expect(spans(schemaAutomergeHandle.doc(), copyPath)).toEqual(editedCopy);
    });

    test("resolves local refs to canonical cached handles", async () => {
        const { schemaAutomergeHandle, store } = createFixture();

        const local = await store.getHandle({ id: schemaRef, version: null });
        expect(local.tag).toBe("Ok");
        if (local.tag === "Err") {
            throw new Error("expected local ref to resolve");
        }
        expect(local.content.automergeHandle).toBe(schemaAutomergeHandle);
        expect(local.content.ref.server).toBe(server);
    });

    test("lists documents related through the API, indexed by link type", async () => {
        const { instanceAutomergeHandle, schemaAutomergeHandle, store } = createFixture();

        const schema = await store.getHandle({ id: schemaRef, version: null, server });
        expect(schema.tag).toBe("Ok");
        if (schema.tag === "Err") {
            throw new Error("expected schema ref to resolve");
        }
        const instance = await store.getHandle({ id: instanceRef, version: null, server });
        expect(instance.tag).toBe("Ok");
        if (instance.tag === "Err") {
            throw new Error("expected instance ref to resolve");
        }

        // The backend's ref ids are resolved back into store handles, and
        // relations of unknown types are dropped.
        expect(await store.listUsedBy(schema.content)).toEqual({
            "analysis-of": [],
            "diagram-in": [],
            "instance-of": [instance.content],
            "llmconversation-of": [],
            instantiation: [],
        });
        expect((await store.listUsedBy(schema.content))["instance-of"][0]?.automergeHandle).toBe(
            instanceAutomergeHandle,
        );

        expect(await store.listDependsOn(instance.content)).toEqual({
            "analysis-of": [],
            "diagram-in": [],
            "instance-of": [schema.content],
            "llmconversation-of": [],
            instantiation: [],
        });
        expect(
            (await store.listDependsOn(instance.content))["instance-of"][0]?.automergeHandle,
        ).toBe(schemaAutomergeHandle);

        // Documents without relations resolve to empty groups.
        expect(await store.listUsedBy(instance.content)).toEqual({
            "analysis-of": [],
            "diagram-in": [],
            "instance-of": [],
            "llmconversation-of": [],
            instantiation: [],
        });
        expect(await store.listDependsOn(schema.content)).toEqual({
            "analysis-of": [],
            "diagram-in": [],
            "instance-of": [],
            "llmconversation-of": [],
            instantiation: [],
        });
    });

    test("snapshots are stable, detached, and refresh without subscribers", async () => {
        const { schema, store } = await createFixtureWithSchema();
        const before = store.getDocumentSnapshot(schema.handle);
        expect(store.getDocumentSnapshot(schema.handle)).toBe(before);
        expect(() => structuredClone(before)).not.toThrow();
        schema.update({ title: "Changed" });
        const after = store.getDocumentSnapshot(schema.handle);
        expect(after).not.toBe(before);
        expect(after).toMatchObject({ name: "Changed" });
        expect(before).toMatchObject({ name: "" });
        expect(store.getDocumentSnapshot(schema.handle)).toBe(after);
    });

    test("subscriptions deliver handles without initial delivery", async () => {
        const { schema, store } = await createFixtureWithSchema();
        const received: object[] = [];
        const stop = store.subscribe(schema.handle, (handle) => {
            expect(handle).toBe(schema.handle);
            received.push(store.getDocumentSnapshot(handle));
        });
        expect(received).toEqual([]);
        schema.update({ title: "Changed" });
        expect(received).toEqual([store.getDocumentSnapshot(schema.handle)]);
        stop();
        stop();
        schema.update({ title: "Unobserved" });
        expect(received).toHaveLength(1);
    });

    test("edits during notifications preserve saved snapshots while reads reflect current state", async () => {
        const { schema, store } = await createFixtureWithSchema();
        const received: object[] = [];
        let outerSnapshot: object | undefined;
        const stopFirst = store.subscribe(schema.handle, (handle) => {
            const snapshot = store.getDocumentSnapshot(handle);
            if (snapshot.name === "Outer") {
                outerSnapshot = snapshot;
                schema.update({ title: "Inner" });
            }
        });
        const stopSecond = store.subscribe(schema.handle, (handle) =>
            received.push(store.getDocumentSnapshot(handle)),
        );
        schema.update({ title: "Outer" });
        // Automerge defers the listener's edit until the current change is delivered.
        expect(received).toMatchObject([{ name: "Outer" }, { name: "Inner" }]);
        expect(outerSnapshot).toMatchObject({ name: "Outer" });
        expect(store.getDocumentSnapshot(schema.handle)).toBe(received[1]);
        stopFirst();
        stopSecond();
    });

    test("drafts, commits, undo, and remote merges select fresh snapshots", async () => {
        const { schema, store, schemaAutomergeHandle, repo } = await createFixtureWithSchema();
        const before = store.getDocumentSnapshot(schema.handle);
        const draft = store.createDraft(schema.handle);
        store.changeDocument(draft, (doc) => {
            doc.name = "Draft";
        });
        const draftSnapshot = store.getDocumentSnapshot(draft);
        expect(store.getDocumentSnapshot(schema.handle)).toBe(before);
        const change = store.commitDraft(schema.handle, draft);
        expect(store.getDocumentSnapshot(schema.handle)).toMatchObject({ name: "Draft" });
        store.revertCommit(schema.handle, change);
        expect(store.getDocumentSnapshot(schema.handle)).toMatchObject({ name: "" });
        expect(draftSnapshot).toMatchObject({ name: "Draft" });
        expect(before).toMatchObject({ name: "" });
        const remote = repo.clone(schemaAutomergeHandle);
        remote.change((doc) => {
            doc.name = "Remote";
        });
        schemaAutomergeHandle.merge(remote);
        expect(store.getDocumentSnapshot(schema.handle)).toMatchObject({ name: "Remote" });
    });

    test("notebook dump returns a detached plain document", async () => {
        const { schema, store } = await createFixtureWithSchema();
        schema.add(Type, { label: "Person" });

        const local = await store.getHandle({ id: schemaRef, version: null });
        expect(local.tag).toBe("Ok");
        if (local.tag === "Err") {
            throw new Error("expected local ref to resolve");
        }
        const handle = local.content;

        const dumped = schema.dump();
        expect(dumped).not.toBe(store.getDocumentSnapshot(handle));
        expect(dumped).toEqual(store.getDocumentSnapshot(handle));

        // Mutating the dump does not write back to the notebook.
        dumped.name = "mutated dump";
        expect(schema.title).toBe("");
    });

    test("drafts resolve by their own refs while sources stay committed", async () => {
        const { store } = createFixture();

        const local = await store.getHandle({ id: schemaRef, version: null });
        expect(local.tag).toBe("Ok");
        if (local.tag === "Err") {
            throw new Error("expected local ref to resolve");
        }
        const source = local.content;

        const draft = store.createDraft(source);
        const draftRef = store.getDocumentRef(draft);

        // The draft's own ref resolves to the draft, while the source's ref
        // keeps resolving to the committed document.
        const resolvedDraft = await store.getHandle(draftRef);
        expect(resolvedDraft.tag).toBe("Ok");
        if (resolvedDraft.tag === "Err") {
            throw new Error("expected the draft's ref to resolve");
        }
        expect(resolvedDraft.content).toBe(draft);
        const resolvedSource = await store.getHandle({ id: schemaRef, version: null });
        expect(resolvedSource.tag).toBe("Ok");
        if (resolvedSource.tag === "Err") {
            throw new Error("expected the source's ref to resolve");
        }
        expect(resolvedSource.content).toBe(source);

        store.commitDraft(source, draft);
        // Once committed, the draft's ref no longer resolves.
        expect((await store.getHandle(draftRef)).tag).toBe("Err");
    });

    test("transaction drafts do not mutate source projections (automerge-repo#721)", async () => {
        const { binder, schema } = await createFixtureWithSchema();

        const { tx, draftDocs } = await binder.beginTransaction({ schema });
        try {
            draftDocs.schema.add(Type, { label: "Person" });

            expect(draftDocs.schema.cellsOf(Type)).toHaveLength(1);
            expect(schema.cellsOf(Type)).toHaveLength(0);
        } finally {
            tx.abort();
        }
    });

    test("reverting a commit restores deleted rich text blocks", async () => {
        const { schemaAutomergeHandle, store } = createFixture();

        const cell = Nb.newRichTextCell();
        const path = ["notebook", "cellContents", cell.id, "content"];
        schemaAutomergeHandle.change((doc) => {
            doc.notebook.cellContents[cell.id] = cell;
            doc.notebook.cellOrder.push(cell.id);
            splitBlock(doc, path, 0, { type: "paragraph", parents: [], attrs: {} });
            splice(doc, path, 1, 0, "Hello");
            splitBlock(doc, path, 6, { type: "paragraph", parents: [], attrs: {} });
            splice(doc, path, 7, 0, "World");
        });
        const twoParagraphs = spans(schemaAutomergeHandle.doc(), path);
        expect(twoParagraphs).toHaveLength(4);

        const local = await store.getHandle({ id: schemaRef, version: null });
        if (local.tag === "Err") {
            throw new Error("expected local ref to resolve");
        }
        const source = local.content;

        // Delete the second paragraph (its block marker plus text) in a draft.
        const draft = store.createDraft(source);
        store.changeDocument(draft, (doc) => {
            splice(doc as ModelDocument, path, 6, 6);
        });
        const change = store.commitDraft(source, draft);
        expect(spans(schemaAutomergeHandle.doc(), path)).toHaveLength(2);

        // The inverse diff re-inserts the block marker
        store.revertCommit(source, change);
        expect(spans(schemaAutomergeHandle.doc(), path)).toEqual(twoParagraphs);
    });

    test("discarded drafts stop resolving", async () => {
        const { store } = createFixture();

        const local = await store.getHandle({ id: schemaRef, version: null });
        expect(local.tag).toBe("Ok");
        if (local.tag === "Err") {
            throw new Error("expected local ref to resolve");
        }
        const source = local.content;

        const draft = store.createDraft(source);
        const draftRef = store.getDocumentRef(draft);

        store.discardDraft(draft);
        expect((await store.getHandle(draftRef)).tag).toBe("Err");
    });
});
