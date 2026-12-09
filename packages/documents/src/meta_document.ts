import type { DocInfo, RelationInfo, UserState } from "catcolab-api/src/user_state";
import { stringify as uuidStringify } from "uuid";

import type { LinkType } from "catcolab-document-types";
import type { DocumentRef } from "./document-store";
import { assertExhaustive } from "./util/assert_exhaustive";
import type { DeepReadonly } from "./util/deep-readonly";
import { stringUnionToArray } from "./util/string-union-to-array";

export type { DocInfo, RelationInfo, UserInfo } from "catcolab-api/src/user_state";

export type MetaDocumentData = UserState;

export interface RelatedDocumentsParams {
    docRef: DocumentRef;
    direction: "depends-on" | "used-by" | "both";
    linkTypes?: readonly LinkType[];
}

/** Search parameters. If more than one field is given they are combined with a logical AND. */
export interface DocumentSearchParams {
    /** Document status, defaults to `"active"`. */
    status?: "active" | "deleted";
    /** Case-insensitive sub-string match of the title. */
    titleContains?: string;
    /** Document relation description. */
    relatedTo?: RelatedDocumentsParams;
}

export type DocumentSearchResult = DeepReadonly<
    DocInfo & { ref: DocumentRef; matchedLinkTypes?: LinkType[] }
>;

export const documentLinkTypes = Object.freeze(
    stringUnionToArray<LinkType>()(
        "analysis-of",
        "diagram-in",
        "instance-of",
        "llmconversation-of",
        "instantiation",
    ),
);

const knownLinkTypes: ReadonlySet<string> = new Set(documentLinkTypes);

function isLinkType(value: string): value is LinkType {
    return knownLinkTypes.has(value);
}

function relatedCandidates(
    documents: DeepReadonly<MetaDocumentData["documents"]>,
    { docRef, direction, linkTypes }: RelatedDocumentsParams,
): Map<string, Set<LinkType>> {
    const candidates = new Map<string, Set<LinkType>>();
    const origin = documents[docRef.id];
    if (!origin || origin.deletedAt !== null) {
        return candidates;
    }
    let relations: readonly DeepReadonly<RelationInfo>[];
    switch (direction) {
        case "depends-on":
            relations = origin.dependsOn;
            break;
        case "used-by":
            relations = origin.usedBy;
            break;
        case "both":
            relations = [...origin.dependsOn, ...origin.usedBy];
            break;
        default:
            return assertExhaustive(direction);
    }
    for (const { refId, relationType } of relations) {
        if (!isLinkType(relationType) || (linkTypes && !linkTypes.includes(relationType))) {
            continue;
        }
        const id = uuidStringify(new Uint8Array(refId));
        if (id !== docRef.id) {
            const types = candidates.get(id) ?? new Set<LinkType>();
            types.add(relationType);
            candidates.set(id, types);
        }
    }
    return candidates;
}

/** Filter documents by matching title and status. */
export function filterDocuments(
    documents: DeepReadonly<MetaDocumentData["documents"]>,
    { status = "active", titleContains = "", relatedTo }: DocumentSearchParams,
): readonly DocumentSearchResult[] {
    const substring = titleContains.trim().toLowerCase();
    const matches: DocumentSearchResult[] = [];
    const candidates =
        relatedTo === undefined ? undefined : relatedCandidates(documents, relatedTo);
    const ids = candidates === undefined ? Object.keys(documents) : candidates.keys();
    const server = relatedTo?.docRef.server;
    for (const id of ids) {
        const doc = documents[id];
        if (
            doc !== undefined &&
            (doc.deletedAt === null) === (status === "active") &&
            doc.name.toLowerCase().includes(substring)
        ) {
            const types = candidates?.get(id);
            matches.push({
                ...doc,
                ref: { id, version: null, ...(server === undefined ? {} : { server }) },
                ...(types === undefined ? {} : { matchedLinkTypes: [...types] }),
            });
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
