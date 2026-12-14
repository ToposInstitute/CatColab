import type { DocInfo, UserState } from "catcolab-api/src/user_state";

import type { DeepReadonly } from "./util/deep-readonly";

export type { DocInfo, RelationInfo, UserInfo } from "catcolab-api/src/user_state";

export type MetaDocumentData = UserState;

export function matchingDocuments<T extends DeepReadonly<DocInfo>>(
    documents: Readonly<Record<string, T | undefined>>,
    { query, deleted }: { query: string; deleted: boolean },
): [string, T][] {
    const substring = query.toLowerCase();
    const matches: [string, T][] = [];
    for (const [id, doc] of Object.entries(documents)) {
        if (
            doc &&
            (doc.deletedAt !== null) === deleted &&
            doc.name.toLowerCase().includes(substring)
        ) {
            matches.push([id, doc]);
        }
    }
    return matches;
}

export interface MetaDocument {
    data(): DeepReadonly<MetaDocumentData>;
    onChange(callback: () => void): () => void;
}
