import {
    applyPatches,
    diff,
    getHeads,
    type Heads,
    load,
    save,
    spans,
    toJS,
    updateSpans,
} from "@automerge/automerge";
import { DocHandle, generateAutomergeUrl, parseAutomergeUrl } from "@automerge/automerge-repo";
import type { Auth } from "firebase/auth";
import invariant from "tiny-invariant";

import { Nb } from "catcolab-document-methods";
import type { Document, Notebook } from "catcolab-document-types";
import {
    type Binder,
    createBinder,
    DeepReadonly,
    type DocumentAccess,
    type DocumentChange,
    type DocumentRef,
    type DocumentStore,
    type MetaDocument,
    type Result,
} from "catcolab-documents";
import { createApiMetaDocument } from "./meta_document";
import type { Api } from "./types";

export type ApiDocumentHandle = {
    automergeHandle: DocHandle<Document>;

    ref: DocumentRef;
};

/** The version type of the API document store: Automerge heads. */
export type ApiDocumentVersion = Heads;

export type ApiDocumentStore = DocumentStore<ApiDocumentHandle, Heads>;

/** A binder over the API document store. */
export type ApiBinder = Binder<ApiDocumentHandle, Heads> & {
    dispose(): void;
};

/** Create a binder over the document store for an API client and Firebase auth.

The binder should be created once per API client and shared across the
application (via context) so that document handles are cached and deduplicated
between loads. Dispose it when the owning provider is destroyed to release
metadata and auth subscriptions.
 */
export function createApiBinder(api: Api, auth: Auth): ApiBinder {
    const apiMeta = createApiMetaDocument(api, auth);
    const binder = createBinder(createApiDocumentStore(api, apiMeta.doc));
    return { ...binder, dispose: apiMeta.dispose };
}

/** Adapt frontend Automerge documents to the storage boundary used by catcolab-documents.

The metadata document tracks relations between documents and may update while
the store lives.
 */
export function createApiDocumentStore(api: Api, meta: MetaDocument): ApiDocumentStore {
    const handles = new Map<string, ApiDocumentHandle>();
    const accessByHandle = new WeakMap<ApiDocumentHandle, DocumentAccess>();
    const draftSources = new WeakMap<ApiDocumentHandle, ApiDocumentHandle>();

    function getDocumentAccess(handle: ApiDocumentHandle): DocumentAccess {
        const source = draftSources.get(handle);
        if (source) {
            return getDocumentAccess(source);
        }
        return accessByHandle.get(handle) ?? "readonly";
    }

    const cacheHandle = (
        ref: DocumentRef,
        automergeHandle: DocHandle<Document>,
        access: DocumentAccess,
    ) => {
        const existing = handles.get(ref.id);
        if (existing?.automergeHandle === automergeHandle) {
            existing.ref = ref;
            accessByHandle.set(existing, access);
            return existing;
        }
        if (existing) {
            accessByHandle.set(existing, "readonly");
        }
        const handle = { automergeHandle, ref };
        handles.set(ref.id, handle);
        accessByHandle.set(handle, access);
        return handle;
    };

    // With read-only access, the API loads a copy that never syncs to the server.
    // Resolve the handle again on each load so that after a write grant, edits go
    // to the server-synced document rather than the old local copy.
    async function loadHandle(ref: DocumentRef): Promise<ApiDocumentHandle> {
        const { permissions } = await api.getDocRef(ref.id);
        const docHandle = await api.getDocHandle(ref.id);
        const canWrite = [permissions.anyone, permissions.user].some(
            (level) => level === "Write" || level === "Own",
        );
        return cacheHandle(ref, docHandle, canWrite ? "writable" : "readonly");
    }

    const draftHandle = (automergeDraft: DocHandle<Document>): ApiDocumentHandle => ({
        automergeHandle: automergeDraft,
        ref: {
            id: automergeDraft.documentId,
            version: null,
            server: api.serverHost,
        },
    });

    async function getHandle(ref: DocumentRef): Promise<Result<ApiDocumentHandle>> {
        if (ref.version !== null) {
            return {
                tag: "Err",
                content: [
                    { message: "Pinned document refs are not supported.", path: ["version"] },
                ],
            };
        }
        if (ref.server && ref.server !== api.serverHost) {
            return {
                tag: "Err",
                content: [
                    {
                        message: `Cannot resolve a document on server "${ref.server}".`,
                        path: ["server"],
                    },
                ],
            };
        }
        const canonicalRef = { ...ref, server: ref.server || api.serverHost };

        const cached = handles.get(ref.id);
        if (cached && draftSources.has(cached)) {
            return { tag: "Ok", content: cached };
        }
        try {
            return { tag: "Ok", content: await loadHandle(canonicalRef) };
        } catch (error) {
            return {
                tag: "Err",
                content: [
                    {
                        message: error instanceof Error ? error.message : String(error),
                        path: ["id"],
                    },
                ],
            };
        }
    }

    const createAutomergeDraft = (source: DocHandle<Document>): DocHandle<Document> => {
        const { documentId } = parseAutomergeUrl(generateAutomergeUrl());
        const draft = new DocHandle<Document>(documentId, () => {
            throw new Error("Document refs are not supported on drafts.");
        });
        // We `save` and `load` rather than `clone` due to how solidjs and automerge interact: https://github.com/chee/solid-automerge/pull/8
        draft.update(() => load<Document>(save(source.doc())));
        draft.doneLoading();
        return draft;
    };

    return {
        meta,
        getDocumentAccess,
        async createHandle(initialDoc) {
            const refId = await api.createDoc(initialDoc);
            return loadHandle({ id: refId, version: null, server: api.serverHost });
        },
        getDocumentSnapshot: (handle) => makeDocumentSnapshot(handle.automergeHandle),
        changeDocument: (handle, fn) => handle.automergeHandle.change(fn),
        duplicateRichTextCell: (handle, cellId) => {
            let copyId: string | undefined;
            handle.automergeHandle.change((doc) => {
                invariant(
                    "notebook" in doc,
                    "Invalid notebook given to store.duplicateRichTextCell",
                );
                copyId = duplicateRichTextCell(doc.notebook, cellId);
            });
            return copyId;
        },
        subscribe: (handle, callback) => {
            const onChange = () => callback(handle);
            handle.automergeHandle.on("change", onChange);
            return () => {
                handle.automergeHandle.off("change", onChange);
            };
        },
        getDocumentRef: (handle) => handle.ref,
        getHandle,
        createDraft: (handle) => {
            const automergeDraft = createAutomergeDraft(handle.automergeHandle);
            const draft = draftHandle(automergeDraft);
            draftSources.set(draft, handle);
            handles.set(automergeDraft.documentId, draft);
            return draft;
        },
        commitDraft: (handle, draft) => {
            // Trust automerge to figure this out
            const before = getHeads(handle.automergeHandle.doc());
            handle.automergeHandle.merge(draft.automergeHandle);
            const after = getHeads(handle.automergeHandle.doc());

            handles.delete(draft.automergeHandle.documentId);
            draftSources.delete(draft);
            void draft.automergeHandle.whenReady().then(() => draft.automergeHandle.delete());
            return { before, after };
        },
        discardDraft: (draft) => {
            handles.delete(draft.automergeHandle.documentId);
            draftSources.delete(draft);
            void draft.automergeHandle.whenReady().then(() => draft.automergeHandle.delete());
        },
        revertCommit: (handle, change: DocumentChange<Heads>) => {
            // Trust automerge to figure this out.
            const inverse = diff(handle.automergeHandle.doc(), change.after, change.before);
            handle.automergeHandle.change((doc) => {
                applyPatches(doc, inverse);
            });
        },
    };
}

/* Duplicate an Automerge Prosemirror rich-text cell.
 *
 * FIXME: Once we switch to using `catcolab-documents` for editors we shouldn't
 * need to export this utility. */
export function duplicateRichTextCell(
    notebook: Notebook<unknown>,
    cellId: string,
): string | undefined {
    const index = notebook.cellOrder.indexOf(cellId);

    invariant(index !== -1, `Invalid cellId given to duplicateRichTextCell: ${cellId}`);
    invariant(
        notebook.cellContents[cellId]?.tag === "rich-text",
        `Non rich-text cell given to duplicateRichTextCell: ${cellId}`,
    );

    const contentPath = (id: string) => ["cellContents", id, "content"];
    const content = spans(notebook, contentPath(cellId));
    const copy = Nb.newRichTextCell();
    Nb.insertCellAtIndex(notebook, copy, index + 1);
    updateSpans(notebook, contentPath(copy.id), content);
    return copy.id;
}

const snapshotCache = new WeakMap<
    DocHandle<Document>,
    { heads: string; snapshot: DeepReadonly<Document> }
>();

/** Materialize a document, preserving identity across merges with unchanged heads. */
function makeDocumentSnapshot(
    handle: DocHandle<Document>,
    document: Readonly<Document> = handle.doc(),
): DeepReadonly<Document> {
    const heads = getHeads<Document>(document).toSorted().join(",");
    const cached = snapshotCache.get(handle);
    if (cached?.heads === heads) {
        return cached.snapshot;
    }
    const snapshot = structuredClone(toJS<Document>(document));
    snapshotCache.set(handle, { heads, snapshot });
    return snapshot;
}
