import type { DocInfo, UserState } from "catcolab-api/src/user_state";

import type { DocumentRef } from "./document-store";
import type { DeepReadonly } from "./util/deep-readonly";

export type { DocInfo, RelationInfo, UserInfo } from "catcolab-api/src/user_state";

export type MetaDocumentData = UserState;

export interface DocumentSearchOptions {
    /** Defaults to `"active"`. */
    status?: "active" | "deleted";
}

export type DocumentSearchResult = DeepReadonly<DocInfo & { ref: DocumentRef }>;

/** Filter documents by matching title and status. */
export function filterDocuments(
    documents: DeepReadonly<MetaDocumentData["documents"]>,
    query: string,
    { status = "active" }: DocumentSearchOptions = {},
): readonly DocumentSearchResult[] {
    const substring = query.trim().toLowerCase();
    const matches: DocumentSearchResult[] = [];
    for (const [id, doc] of Object.entries(documents)) {
        if (
            doc !== undefined &&
            (doc.deletedAt === null) === (status === "active") &&
            doc.name.toLowerCase().includes(substring)
        ) {
            matches.push({ ...doc, ref: { id, version: null } });
        }
    }
    return matches.toSorted(
        status === "deleted"
            ? (a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0)
            : (a, b) => b.currentSnapshotUpdatedAt - a.currentSnapshotUpdatedAt,
    );
}

export interface MetaDocument {
    data(): DeepReadonly<MetaDocumentData>;
    onChange(callback: () => void): () => void;
}
