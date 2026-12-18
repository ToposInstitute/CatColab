// @vitest-environment happy-dom
// The happy-dom environment makes solid-js resolve to its reactive client
// build, which the reactive projection tests depend on.
import { ImmutableString, mark, spans, splice, splitBlock } from "@automerge/automerge";
import { type DocHandle, Repo } from "@automerge/automerge-repo";
import type { UserState } from "catcolab-api/src/user_state";
import { createDocumentDataView, createInstanceValidationView } from "catcolab-documents-solid";
import { SimpleOlog, Type } from "catcolab-logics/simple-olog";
import { SimpleSchema } from "catcolab-logics/simple-schema";
import { type Auth, onAuthStateChanged } from "firebase/auth";
import {
    createComponent,
    createRenderEffect,
    createRoot,
    createSignal,
    type Resource,
} from "solid-js";
import { parse as uuidParse } from "uuid";
import { describe, expect, test, vi } from "vitest";

import type { Permissions } from "catcolab-api";
import {
    Instance as LegacyInstance,
    Model,
    type ModelDocument,
    Nb,
} from "catcolab-document-methods";
import {
    assertWritableDocument,
    createBinder,
    createInMemoryStore,
    defineShape,
    type InstanceDocument,
    type MetaDocument,
    type MetaDocumentData,
    RichText,
} from "catcolab-documents";
import {
    type ScopedLLMConversation,
    useLLMConversationsOf,
} from "../llm_conversation/use_llm_conversations_of";
import { INITIAL_USER_STATE, useUserState } from "../user/user_state_context";
import { UserStateProvider } from "../user/user_state_provider";
import { ApiContext, BinderContext } from "./context";
import { makeLiveDoc } from "./document";
import { type ApiBinder, createApiBinder, createApiDocumentStore } from "./document_store";
import type { Api } from "./types";

vi.mock("firebase/auth", async (importOriginal) => ({
    ...(await importOriginal<typeof import("firebase/auth")>()),
    onAuthStateChanged: vi.fn<typeof onAuthStateChanged>(),
}));

function apiMetaFixture() {
    let notify!: () => Promise<void>;
    const stopAuth = vi.fn<() => void>();
    vi.mocked(onAuthStateChanged).mockImplementation((_auth, next) => {
        if (typeof next !== "function") {
            throw new Error("Expected auth callback");
        }
        notify = () => Promise.resolve(next(null));
        return stopAuth;
    });
    const query = vi.fn<() => Promise<{ tag: "Ok"; content: string }>>();
    const find = vi.fn<(id: string) => Promise<DocHandle<UserState>>>();
    const api = {
        rpc: { get_user_state_doc_id: { query } },
        repo: { find },
    } as unknown as Api;
    const binder = createApiBinder(api, {} as Auth);
    return {
        binder,
        meta: { doc: binder.meta, dispose: binder.dispose },
        notify,
        query,
        find,
        stopAuth,
        async load(handle: DocHandle<UserState>) {
            query.mockResolvedValue({ tag: "Ok", content: handle.documentId });
            find.mockResolvedValue(handle);
            await notify();
        },
    };
}

function authBinderFixture() {
    const fixture = apiMetaFixture();
    const repo = new Repo();
    const handles = ["alice", "bob"].map((username) =>
        repo.create<UserState>({
            ...structuredClone(INITIAL_USER_STATE),
            profile: { username, displayName: null },
        }),
    );
    const [first, second] = handles as [DocHandle<UserState>, DocHandle<UserState>];
    fixture.query.mockResolvedValue({ tag: "Ok", content: first.documentId });
    fixture.find.mockImplementation(
        async (id) => handles.find((handle) => handle.documentId === id)!,
    );
    return { ...fixture, first, second };
}

describe("API binder meta lifecycle", () => {
    test("loads and rebinds meta on auth changes and cleans up on disposal", async () => {
        const { binder, notify, stopAuth, query, first, second } = authBinderFixture();
        const observed: Array<string | null> = [];
        binder.meta.onChange(() => observed.push(binder.meta.data().profile.username));
        expect(observed).toEqual([]);
        await notify();
        expect(observed).toEqual(["alice"]);
        query.mockResolvedValue({ tag: "Ok", content: second.documentId });
        const reloading = notify();
        expect(binder.meta.data()).toEqual(INITIAL_USER_STATE);
        await reloading;
        expect(observed).toEqual(["alice", null, "bob"]);
        first.change((doc) => {
            doc.profile.username = "ignored";
        });
        expect(binder.meta.data().profile.username).toBe("bob");
        binder.dispose();
        expect(stopAuth).toHaveBeenCalledOnce();
        second.change((doc) => {
            doc.profile.username = "after disposal";
        });
        await notify();
        expect(observed).toEqual(["alice", null, "bob"]);
        expect(query).toHaveBeenCalledTimes(2);
    });

    test("ignores stale handle loads after another auth change", async () => {
        const { binder, notify, query, find, first, second } = authBinderFixture();
        let finish!: (value: DocHandle<UserState>) => void;
        find.mockReturnValueOnce(
            new Promise<DocHandle<UserState>>((resolve) => {
                finish = resolve;
            }),
        );
        const loading = notify();
        await expect.poll(() => find.mock.calls.length).toBe(1);
        query.mockResolvedValue({ tag: "Ok", content: second.documentId });
        await notify();
        finish(first);
        await loading;
        expect(binder.meta.data().profile.username).toBe("bob");
        first.change((doc) => {
            doc.profile.username = "ignored";
        });
        expect(binder.meta.data().profile.username).toBe("bob");
        binder.dispose();
    });
});

describe("API store meta", () => {
    test("exposes binder meta through UserStateContext", async () => {
        const repo = new Repo();
        const { binder, load } = apiMetaFixture();
        let data!: UserState;
        const observed: Array<string | null> = [];
        const dispose = createRoot((dispose) => {
            createComponent(BinderContext.Provider, {
                value: binder,
                get children() {
                    return createComponent(UserStateProvider, {
                        get children() {
                            data = useUserState();
                            createRenderEffect(() => observed.push(data.profile.username));
                            return undefined;
                        },
                    });
                },
            });
            return dispose;
        });
        expect(data).toEqual(binder.meta.data());
        const handle = repo.create<UserState>({
            ...structuredClone(INITIAL_USER_STATE),
            profile: { username: "alice", displayName: null },
            documents: {
                example: {
                    name: "Example",
                    typeName: "model",
                    theory: "simple-olog",
                    permissions: [{ user: null, level: "Read" }],
                    createdAt: 0,
                    deletedAt: null,
                    currentSnapshotUpdatedAt: 1,
                    currentSnapshot: 1,
                    snapshots: { "1": { parent: null, createdAt: 1, heads: [] } },
                    dependsOn: [],
                    usedBy: [],
                },
            },
        });
        await load(handle);
        expect(observed).toEqual([null, "alice"]);
        expect(data.documents.example).toEqual(handle.doc().documents.example);
        expect(binder.searchDocuments({ titleContains: "AMPLE" })).toEqual([
            { ...handle.doc().documents.example, ref: { id: "example", version: null } },
        ]);
        const before = binder.meta.data();
        handle.change((doc) => {
            doc.knownUsers.bob = { username: "bob", displayName: null };
        });
        expect(data.knownUsers.bob?.username).toBe("bob");
        expect(observed).toEqual([null, "alice"]);
        expect(before.knownUsers.bob).toBeUndefined();
        dispose();
        await load(handle);
        expect(observed).toEqual([null, "alice"]);
        binder.dispose();
    });

    test("reads current Automerge snapshots without subscribers and retains the last on disposal", async () => {
        const { binder, notify, first } = authBinderFixture();
        await notify();
        const loaded = binder.meta.data();
        first.change((doc) => {
            doc.profile.username = "updated";
        });
        const updated = binder.meta.data();
        expect(updated.profile.username).toBe("updated");
        expect(loaded.profile.username).toBe("alice");
        binder.dispose();
        first.change((doc) => {
            doc.profile.username = "after disposal";
        });
        expect(binder.meta.data()).toBe(updated);
    });

    test("normalizes immutable strings and preserves relation UUID bytes", async () => {
        const repo = new Repo();
        const refId = uuidParse(crypto.randomUUID());
        const handle = repo.create<UserState>({
            ...structuredClone(INITIAL_USER_STATE),
            profile: {
                username: new ImmutableString("alice") as unknown as string,
                displayName: null,
            },
            documents: {
                example: {
                    usedBy: [{ refId, relationType: "instance-of" }],
                } as UserState["documents"][string],
            },
        });
        const { meta, load } = apiMetaFixture();
        await load(handle);
        expect(meta.doc.data().profile.username).toBe("alice");
        const bytes = meta.doc.data().documents.example?.usedBy[0]?.refId;
        expect(bytes).toBeInstanceOf(Uint8Array);
        expect(bytes).toEqual(refId);
        expect(bytes).not.toBe(refId);
        meta.dispose();
    });
});

const schemaRef = crypto.randomUUID();
const instanceRef = crypto.randomUUID();
const server = "test.catcolab.org";

async function createFixture(
    permissions: Permissions = { anyone: null, user: "Own", users: null },
) {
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
                name: "Schema",
                typeName: "model",
                createdAt: 0,
                dependsOn: [],
                usedBy: [
                    { refId: uuidParse(instanceRef), relationType: "instance-of" },
                    { refId: uuidParse(instanceRef), relationType: "not-a-link" },
                ],
                deletedAt: null,
            },
            [instanceRef]: {
                name: "Instance",
                typeName: "instance",
                createdAt: 0,
                usedBy: [],
                dependsOn: [{ refId: uuidParse(schemaRef), relationType: "instance-of" }],
                deletedAt: null,
            },
        },
    } as unknown as UserState;

    const api = {
        serverHost: server,
        async getDocRef(refId: string) {
            return { refId, permissions, isDeleted: false };
        },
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
    const userStateHandle = repo.create<UserState>(userState);
    const { meta, load } = apiMetaFixture();
    await load(userStateHandle);
    const store = createApiDocumentStore(api, meta.doc);

    return {
        repo,
        binder: createBinder(store),
        instanceAutomergeHandle,
        instanceLiveDoc,
        schemaAutomergeHandle,
        userStateHandle,
        store,
        api,
    };
}

async function createFixtureWithSchema() {
    const fixture = await createFixture();
    const schema = await fixture.binder.loadNotebookFromRef(SimpleOlog, {
        id: schemaRef,
        version: null,
        server,
    });
    expect(schema.tag).toBe("Ok");
    if (schema.tag !== "Ok") {
        throw new Error("expected schema to load");
    }

    assertWritableDocument(schema.content);
    const schemaHandle = await fixture.store.getHandle(schema.content.ref);
    const instanceHandle = await fixture.store.getHandle({
        id: instanceRef,
        version: null,
        server,
    });
    if (schemaHandle.tag === "Err" || instanceHandle.tag === "Err") {
        throw new Error("expected store handles");
    }
    return {
        ...fixture,
        schema: schema.content,
        schemaStoreHandle: schemaHandle.content,
        instanceStoreHandle: instanceHandle.content,
    };
}

describe("API document store", () => {
    test.each([
        { anyone: null, user: "Read", expected: "readonly" },
        { anyone: "Read", user: null, expected: "readonly" },
        { anyone: null, user: "Write", expected: "writable" },
        { anyone: null, user: "Own", expected: "writable" },
        { anyone: "Write", user: "Read", expected: "writable" },
        { anyone: "Own", user: null, expected: "writable" },
        { anyone: "Read", user: "Write", expected: "writable" },
    ] as const)(
        "reports access for public $anyone and user $user",
        async ({ anyone, user, expected }) => {
            const { binder, store } = await createFixture({ anyone, user, users: null });
            const result = await store.getHandle({ id: schemaRef, version: null, server });
            if (result.tag === "Err") {
                throw new Error("expected ref to resolve");
            }
            expect(binder.getDocumentAccess(result.content)).toBe(expected);
        },
    );

    test("writes to the live handle after read access is upgraded", async () => {
        const {
            api,
            binder,
            repo,
            schemaAutomergeHandle: localHandle,
        } = await createFixture({
            anyone: null,
            user: "Read",
            users: null,
        });
        const ref = { id: schemaRef, version: null, server };
        const original = await binder.loadNotebookFromRef(SimpleOlog, ref);
        if (original.tag === "Err") {
            throw new Error("expected read-only schema to load");
        }
        try {
            expect(original.content.access).toBe("readonly");
            const originalTitle = original.content.title;
            const liveHandle = repo.create(original.content.dump());
            vi.spyOn(api, "getDocRef").mockResolvedValue({
                refId: schemaRef,
                permissions: { anyone: null, user: "Write", users: null },
                isDeleted: false,
            });
            vi.spyOn(api, "getDocHandle").mockResolvedValue(liveHandle);

            const refreshed = await binder.loadNotebookFromRef(SimpleOlog, ref);
            if (refreshed.tag === "Err") {
                throw new Error("expected writable schema to load");
            }
            try {
                assertWritableDocument(refreshed.content);
                refreshed.content.update({ title: "Renamed" });
                expect(liveHandle.doc().name).toBe("Renamed");
                expect(localHandle.doc().name).toBe(originalTitle);
            } finally {
                refreshed.content.dispose();
            }
        } finally {
            original.content.dispose();
        }
    });

    test("draft access follows updated source access metadata", async () => {
        const { store, api } = await createFixture();
        const ref = { id: schemaRef, version: null, server };
        const result = await store.getHandle(ref);
        if (result.tag === "Err") {
            throw new Error("expected ref to resolve");
        }
        const handle = result.content;
        const draft = store.createDraft(handle);
        try {
            expect(store.getDocumentAccess(draft)).toBe("writable");
            api.getDocRef = async (refId) => ({
                refId,
                permissions: { anyone: null, user: "Read", users: null },
                isDeleted: false,
            });
            const refreshed = await store.getHandle(ref);
            expect(refreshed).toEqual({ tag: "Ok", content: handle });
            expect(store.getDocumentAccess(handle)).toBe("readonly");
            expect(store.getDocumentAccess(draft)).toBe("readonly");
        } finally {
            store.discardDraft(draft);
        }
    });

    test("does not commit a draft after its source loses write access", async () => {
        const { api, binder, schema, schemaAutomergeHandle, store } =
            await createFixtureWithSchema();
        try {
            const originalTitle = schema.title;
            const { tx, draftDocs } = await binder.beginTransaction({ schema });
            draftDocs.schema.update({ title: "Renamed" });

            vi.spyOn(api, "getDocRef").mockResolvedValue({
                refId: schemaRef,
                permissions: { anyone: null, user: "Read", users: null },
                isDeleted: false,
            });
            const refreshed = await store.getHandle(schema.ref);
            if (refreshed.tag === "Err") {
                throw new Error("expected read-only schema to resolve");
            }
            expect(store.getDocumentAccess(refreshed.content)).toBe("readonly");

            expect(() => tx.commit()).toThrow("Document is read-only");
            expect(schemaAutomergeHandle.doc().name).toBe(originalTitle);
            tx.abort();
            await expect(binder.beginTransaction({ schema })).rejects.toThrow(
                "Document is read-only",
            );
        } finally {
            schema.dispose();
        }
    });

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

        assertWritableDocument(instance.content);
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
        const {
            binder,
            schema,
            store,
            schemaAutomergeHandle,
            schemaStoreHandle,
            instanceStoreHandle,
        } = await createFixtureWithSchema();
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
        assertWritableDocument(instance);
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
            const before = store.getDocumentSnapshot(schemaStoreHandle);
            const rootBefore = schemaAutomergeHandle.doc();
            const schemaDraft = store.createDraft(schemaStoreHandle);
            const instanceDraft = store.createDraft(instanceStoreHandle);
            store.changeDocument(instanceDraft, (document) => {
                const stored = document as InstanceDocument;
                delete stored.tables[table.id]!.rows[row.content.id];
                stored.tables[table.id]!.rowOrder = [];
            });

            // LLM transactions merge the schema even when only instance rows changed.
            store.commitDraft(schemaStoreHandle, schemaDraft);
            expect(schemaAutomergeHandle.doc()).not.toBe(rootBefore);
            expect(store.getDocumentSnapshot(schemaStoreHandle)).toBe(before);
            store.commitDraft(instanceStoreHandle, instanceDraft);
            await expect.poll(() => validation()?.tables[0]?.rows.length).toBe(0);
        } finally {
            dispose();
        }
    });

    test("document snapshots apply map key deletions", async () => {
        const { binder, schema, store, instanceStoreHandle } = await createFixtureWithSchema();
        schema.add(Type, { label: "Person" });

        const instance = await binder.loadInstanceFromRef(schema, {
            id: instanceRef,
            version: null,
            server,
        });
        if (instance.tag !== "Ok") {
            throw new Error("expected instance to load");
        }
        assertWritableDocument(instance.content);
        const table = (await instance.content.validate()).tables[0];
        if (!table) {
            throw new Error("expected entity table");
        }
        const added = await instance.content.addRow(table);
        if (added.tag !== "Ok") {
            throw new Error("expected row to be added");
        }

        const before = store.getDocumentSnapshot(instanceStoreHandle) as InstanceDocument;
        expect(Object.keys(before.tables[table.id]?.rows ?? {})).toEqual([added.content.id]);

        instance.content.deleteRow(table.id, added.content.id);
        const after = store.getDocumentSnapshot(instanceStoreHandle) as InstanceDocument;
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
        const { binder } = await createFixture();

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
        const { schemaAutomergeHandle, store } = await createFixture();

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
        const { schemaAutomergeHandle, store } = await createFixture();

        const local = await store.getHandle({ id: schemaRef, version: null });
        expect(local.tag).toBe("Ok");
        if (local.tag === "Err") {
            throw new Error("expected local ref to resolve");
        }
        expect(local.content.automergeHandle).toBe(schemaAutomergeHandle);
        expect(local.content.ref.server).toBe(server);
    });

    test("searches API documents by relation", async () => {
        const { binder, schema } = await createFixtureWithSchema();
        const result = await binder.loadInstanceFromRef(schema, {
            id: instanceRef,
            version: null,
            server,
        });
        if (result.tag === "Err") {
            throw new Error("expected instance to load");
        }
        const instance = result.content;
        expect(
            binder.searchDocuments({
                titleContains: "instance",
                relatedTo: { docRef: schema.ref, direction: "used-by" },
            }),
        ).toEqual([
            expect.objectContaining({
                ref: instance.ref,
                name: "Instance",
                typeName: "instance",
                matchedLinkTypes: ["instance-of"],
            }),
        ]);
        expect(
            binder.searchDocuments({
                titleContains: "schema",
                relatedTo: { docRef: instance.ref, direction: "depends-on" },
            }),
        ).toEqual([
            expect.objectContaining({ ref: schema.ref, name: "Schema", typeName: "model" }),
        ]);
        expect(
            binder.searchDocuments({
                relatedTo: { docRef: instance.ref, direction: "used-by" },
            }),
        ).toEqual([]);
        expect(
            binder.searchDocuments({
                relatedTo: { docRef: schema.ref, direction: "depends-on" },
            }),
        ).toEqual([]);
    });

    test("relation queries follow meta changes", async () => {
        const { binder, schema, userStateHandle } = await createFixtureWithSchema();
        const related = () =>
            binder.searchDocuments({
                relatedTo: { docRef: schema.ref, direction: "used-by", linkTypes: ["instance-of"] },
            });
        expect(related()).toHaveLength(1);
        userStateHandle.change((doc) => {
            doc.documents[instanceRef]!.deletedAt = Date.now();
        });
        expect(related()).toEqual([]);
        userStateHandle.change((doc) => {
            doc.documents[instanceRef]!.deletedAt = null;
        });
        expect(related()).toHaveLength(1);
        userStateHandle.change((doc) => {
            doc.documents[schemaRef]!.usedBy = [];
        });
        expect(related()).toEqual([]);
    });

    test("snapshots are stable, detached, and refresh without subscribers", async () => {
        const { schema, store, schemaStoreHandle } = await createFixtureWithSchema();
        const before = store.getDocumentSnapshot(schemaStoreHandle);
        expect(store.getDocumentSnapshot(schemaStoreHandle)).toBe(before);
        expect(() => structuredClone(before)).not.toThrow();
        schema.update({ title: "Changed" });
        const after = store.getDocumentSnapshot(schemaStoreHandle);
        expect(after).not.toBe(before);
        expect(after).toMatchObject({ name: "Changed" });
        expect(before).toMatchObject({ name: "" });
        expect(store.getDocumentSnapshot(schemaStoreHandle)).toBe(after);
    });

    test("subscriptions deliver handles without initial delivery", async () => {
        const { schema, store, schemaStoreHandle } = await createFixtureWithSchema();
        const received: object[] = [];
        const stop = store.subscribe(schemaStoreHandle, (handle) => {
            expect(handle).toBe(schemaStoreHandle);
            received.push(store.getDocumentSnapshot(handle));
        });
        expect(received).toEqual([]);
        schema.update({ title: "Changed" });
        expect(received).toEqual([store.getDocumentSnapshot(schemaStoreHandle)]);
        stop();
        stop();
        schema.update({ title: "Unobserved" });
        expect(received).toHaveLength(1);
    });

    test("edits during notifications preserve saved snapshots while reads reflect current state", async () => {
        const { schema, store, schemaStoreHandle } = await createFixtureWithSchema();
        const received: object[] = [];
        let outerSnapshot: object | undefined;
        const stopFirst = store.subscribe(schemaStoreHandle, (handle) => {
            const snapshot = store.getDocumentSnapshot(handle);
            if (snapshot.name === "Outer") {
                outerSnapshot = snapshot;
                schema.update({ title: "Inner" });
            }
        });
        const stopSecond = store.subscribe(schemaStoreHandle, (handle) =>
            received.push(store.getDocumentSnapshot(handle)),
        );
        schema.update({ title: "Outer" });
        // Automerge defers the listener's edit until the current change is delivered.
        expect(received).toMatchObject([{ name: "Outer" }, { name: "Inner" }]);
        expect(outerSnapshot).toMatchObject({ name: "Outer" });
        expect(store.getDocumentSnapshot(schemaStoreHandle)).toBe(received[1]);
        stopFirst();
        stopSecond();
    });

    test("drafts, commits, undo, and remote merges select fresh snapshots", async () => {
        const { store, schemaStoreHandle, schemaAutomergeHandle, repo } =
            await createFixtureWithSchema();
        const before = store.getDocumentSnapshot(schemaStoreHandle);
        const draft = store.createDraft(schemaStoreHandle);
        store.changeDocument(draft, (doc) => {
            doc.name = "Draft";
        });
        const draftSnapshot = store.getDocumentSnapshot(draft);
        expect(store.getDocumentSnapshot(schemaStoreHandle)).toBe(before);
        const change = store.commitDraft(schemaStoreHandle, draft);
        expect(store.getDocumentSnapshot(schemaStoreHandle)).toMatchObject({ name: "Draft" });
        store.revertCommit(schemaStoreHandle, change);
        expect(store.getDocumentSnapshot(schemaStoreHandle)).toMatchObject({ name: "" });
        expect(draftSnapshot).toMatchObject({ name: "Draft" });
        expect(before).toMatchObject({ name: "" });
        const remote = repo.clone(schemaAutomergeHandle);
        remote.change((doc) => {
            doc.name = "Remote";
        });
        schemaAutomergeHandle.merge(remote);
        expect(store.getDocumentSnapshot(schemaStoreHandle)).toMatchObject({
            name: "Remote",
        });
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
        const { store } = await createFixture();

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
        const { schemaAutomergeHandle, store } = await createFixture();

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
        const { store } = await createFixture();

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

function conversationScopeFixture() {
    const store = createInMemoryStore();
    let snapshot = store.meta.data();
    const listeners = new Set<() => void>();
    const replace = (data: typeof snapshot) => {
        snapshot = data;
        for (const listener of listeners) {
            listener();
        }
    };
    const stop = store.meta.onChange(() => replace(store.meta.data()));
    const meta: MetaDocument = {
        data: () => snapshot,
        onChange(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
    };
    const binder = createBinder({ ...store, meta });
    return { binder, meta, replace, stop };
}

function mountConversationScope(
    binder: ReturnType<typeof conversationScopeFixture>["binder"],
    initial: readonly string[],
) {
    return createRoot((dispose) => {
        const [refs, setRefs] = createSignal(initial);
        let conversations!: Resource<ScopedLLMConversation[]>;
        const apiBinder = binder as unknown as ApiBinder;
        createComponent(ApiContext.Provider, {
            value: { serverHost: "" } as Api,
            get children() {
                return createComponent(BinderContext.Provider, {
                    value: apiBinder,
                    get children() {
                        conversations = useLLMConversationsOf(refs);
                        return undefined;
                    },
                });
            },
        });
        return { conversations, setRefs, dispose };
    });
}

describe("LLM conversations in document scope", () => {
    test("uses one-level scope, deduplicates overlapping origins, and sorts newest first", async () => {
        const { binder, stop } = conversationScopeFixture();
        const notebook = await binder.createNotebook(SimpleSchema, { title: "Schema" });
        const instanceResult = await binder.createInstance(notebook, { title: "Instance" });
        if (instanceResult.tag === "Err") {
            throw new Error("Expected instance");
        }
        const instance = instanceResult.content;
        const clock = vi.spyOn(Date, "now").mockReturnValue(100);
        let older;
        let newer;
        try {
            older = await binder.createLLMConversation(notebook, "test", { title: "Older" });
            clock.mockReturnValue(200);
            newer = await binder.createLLMConversation(instance, "test", { title: "Newer" });
        } finally {
            clock.mockRestore();
        }
        const unrelated = await binder.createNotebook(SimpleSchema, { title: "Unrelated" });
        await binder.createLLMConversation(unrelated, "test", { title: "Outside scope" });
        await binder.createLLMConversation(newer, "test", { title: "Too far" });
        const owner = mountConversationScope(binder, [
            notebook.ref.id,
            instance.ref.id,
            notebook.ref.id,
        ]);
        try {
            await expect
                .poll(() => owner.conversations()?.map(({ conversation }) => conversation.ref.id))
                .toEqual([newer.ref.id, older.ref.id]);
            expect(owner.conversations()?.map(({ attachment }) => attachment.ref.id)).toEqual([
                instance.ref.id,
                notebook.ref.id,
            ]);
        } finally {
            owner.dispose();
            stop();
        }
    });

    test("updates for newly related documents, conversation creation, and deletion", async () => {
        const { binder, meta, replace, stop } = conversationScopeFixture();
        const notebook = await binder.createNotebook(SimpleSchema, { title: "Schema" });
        const getSnapshot = vi.spyOn(binder, "getDocumentSnapshotFromRef");
        const owner = mountConversationScope(binder, [notebook.ref.id]);
        try {
            await expect.poll(() => owner.conversations()).toEqual([]);
            expect(getSnapshot).not.toHaveBeenCalled();
            const result = await binder.createInstance(notebook, { title: "New instance" });
            if (result.tag === "Err") {
                throw new Error("Expected instance");
            }
            expect(getSnapshot).not.toHaveBeenCalled();
            const conversation = await binder.createLLMConversation(result.content, "test", {
                title: "New conversation",
            });
            await expect
                .poll(() => owner.conversations()?.map(({ conversation }) => conversation.ref.id))
                .toEqual([conversation.ref.id]);
            expect(getSnapshot.mock.calls.map(([ref]) => ref.id)).toContain(result.content.ref.id);
            const data = structuredClone(meta.data()) as MetaDocumentData;
            data.documents[conversation.ref.id]!.deletedAt = Date.now();
            replace(data);
            await expect.poll(() => owner.conversations()).toEqual([]);
            owner.setRefs([]);
            await expect.poll(() => owner.conversations()).toEqual([]);
        } finally {
            owner.dispose();
            stop();
        }
    });
});
