export type { DocumentChange, DocumentRef, DocumentStore } from "./document-store";
export {
    documentLink,
    documentLinks,
    documentRefsEqual,
    fromStableRef,
    getDocumentSnapshot,
    toStableRef,
} from "./document-store";
export { createDocumentSnapshot, createInMemoryStore } from "./in-memory";
