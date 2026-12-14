import { type Accessor, createMemo, createSignal, getOwner, onCleanup } from "solid-js";

import type { Binder, DocumentSearchParams } from "catcolab-documents";

export function createDocumentSearchView(
    binder: Pick<Binder<unknown, unknown>, "meta" | "searchDocuments">,
    params: DocumentSearchParams | Accessor<DocumentSearchParams>,
) {
    if (!getOwner()) {
        throw new Error("Document search views must be created within a Solid owner.");
    }

    const [revision, setRevision] = createSignal(0);
    onCleanup(binder.meta.onChange(() => setRevision((value) => value + 1)));
    return createMemo(() => {
        revision();
        return binder.searchDocuments(typeof params === "function" ? params() : params);
    });
}
