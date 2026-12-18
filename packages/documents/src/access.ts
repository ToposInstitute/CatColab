import type { DocumentAccess } from "./document-store";

export type WritableDoc<D> = Extract<D, { readonly access: "writable" }>;
export type ReadonlyDoc<D> = Extract<D, { readonly access: "readonly" }>;

export function assertWritableDocument<T extends { readonly access: DocumentAccess }>(
    document: T,
): asserts document is WritableDoc<T> {
    if (document.access !== "writable") {
        throw new Error("Document is read-only");
    }
}

const documentReaders = new WeakMap<object, object>();

export function getDocumentReader(document: object): object {
    const reader = documentReaders.get(document);
    if (reader === undefined) {
        throw new Error("Document was not configured with access.");
    }
    return reader;
}

export function configureDocumentWithAccess<R extends object, W extends object>(
    reader: R,
    writer: W,
    access: DocumentAccess,
): (R & { readonly access: "readonly" }) | (R & W & { readonly access: "writable" }) {
    const readonlyReader = Object.assign(reader, { access: "readonly" as const });
    documentReaders.set(readonlyReader, readonlyReader);
    if (access === "readonly") {
        return readonlyReader;
    }
    const document = Object.assign(
        Object.defineProperties({} as R, Object.getOwnPropertyDescriptors(reader)),
        writer,
        { access: "writable" as const },
    );
    documentReaders.set(document, readonlyReader);
    return document;
}
