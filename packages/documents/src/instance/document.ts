import type { InstanceDocument } from "catcolab-document-methods";
import type { Document } from "catcolab-document-types";
import { configureDocumentWithAccess } from "../access";
import type { DocumentRef, DocumentStore } from "../document-store";
import { registerDocument } from "../document/handle_registry";
import type { ModelDocument } from "../model/document";
import type { Notebook } from "../model/document";
import type { ElaboratedModel, ModelValidation } from "../model/elaborated-model";
import type { Result } from "../result";
import { assertInstanceCapableShape, type Shape } from "../shape";
import type { Commit } from "../transaction";
import { createSubscriptionScope } from "../util/subscription-scope";
import { getInstanceData, type InstanceData } from "./data";
import type { TableIssue } from "./errors";
import {
    addInstanceRowsToStore,
    deleteOrphanedFieldFromStore,
    deleteOrphanedTableFromStore,
    updateInstanceFieldByIdInStore,
    updateInstanceFieldsByLabelInStore,
} from "./table-methods";
import type { FieldValue, InstancePath, InstanceTable, LiteralValue, TableRow } from "./tables";
import { createInstanceValidator } from "./validation";

export type { InstanceDocument } from "catcolab-document-methods";

/** API for an instance document and its schema-derived tables. */
export interface InstanceReader<S extends Shape = Shape> {
    readonly ref: Readonly<DocumentRef>;
    readonly shape: S;
    data(): InstanceData;
    readonly title: string;

    dump(): InstanceDocument;

    /** Validate the schema and instance data. Schema issues are reported by
    `modelValidation`; instance-data issues are reported by `issues`. */
    validate(): Promise<InstanceValidation<S>>;
    /** Subscribe to changes to either the instance document or its schema. */
    onChange(callback: () => void): () => void;
    /** Revalidate initially and whenever either the instance or its schema changes. */
    onValidate(callback: (validation: InstanceValidation<S>) => void): () => void;

    /** Release this owner's change/validation subscriptions.
    Call when the instance is no longer used. Idempotent. */
    dispose(): void;
}

export interface InstanceWriter<H = unknown, V = unknown> {
    update(patch: Partial<{ title: string }>): void;
    addRow(
        table: InstanceTable,
        options?: { label?: string; values?: Record<string, LiteralValue | TableRow> },
    ): Promise<Result<TableRow>>;
    addRows(
        additions: ReadonlyArray<{
            table: InstanceTable;
            label?: string;
            values?: ReadonlyArray<Record<string, LiteralValue | TableRow>>;
        }>,
    ): Promise<Result<ReadonlyArray<TableRow>>>;
    updateRow(
        row: TableRow,
        options?: { label?: string; values?: Record<string, LiteralValue | TableRow> },
    ): Promise<Result<void>>;
    updateRows(
        updates: ReadonlyArray<{
            row: TableRow;
            label?: string;
            values?: ReadonlyArray<Record<string, LiteralValue | TableRow>>;
        }>,
    ): Promise<Result<void>>;
    set(
        row: TableRow,
        morphism: { id: string },
        value: LiteralValue | TableRow,
    ): Promise<Result<void>>;

    /** Delete stored rows without requiring a valid schema. */
    deleteRow(tableId: string, rowId: string): void;
    deleteRows(rows: ReadonlyArray<{ tableId: string; rowId: string }>): void;

    /** Delete a stored table that has no entity in the schema. */
    deleteOrphanedTable(tableId: string): Promise<Result<void>>;
    /** Delete a stored field from every row of a table when the field has no
    morphism in the schema. */
    deleteOrphanedColumn(tableId: string, fieldId: string): Promise<Result<void>>;

    /** Undo the changes this instance's document received in a commit. */
    revert(commit: Commit<H, V>): void;
}

export type Instance<S extends Shape = Shape, H = unknown, V = unknown> =
    | (InstanceReader<S> & { readonly access: "readonly" })
    | (InstanceReader<S> & InstanceWriter<H, V> & { readonly access: "writable" });

/** The result of validating an instance and its schema. */
export interface InstanceValidation<out S extends Shape = Shape> {
    /** The result of elaborating and validating the instance's schema. */
    readonly modelValidation: ModelValidation<S>;
    /** The instance's tables, including any orphaned stored data. */
    readonly tables: ReadonlyArray<InstanceTable>;
    /** Problems with the instance data; empty when the data is valid. */
    readonly issues: ReadonlyArray<TableIssue>;
    /** Read one table, row, or field from the validated tables. */
    get(path: InstancePath): Result<InstanceTable | TableRow | FieldValue>;
}

/** Create a store-backed instance.

Schema-derived operations elaborate the schema on demand and work against the
resulting model even when the schema is only partially valid. */
export function instanceFromStore<Handle, S extends Shape, Version>(
    schema: Notebook<S, ModelDocument, Handle, Version>,
    store: DocumentStore<Handle, Version>,
    handle: Handle,
): Instance<S, Handle, Version> {
    const shape = schema.shape;
    assertInstanceCapableShape(shape);

    const scope = createSubscriptionScope();

    function currentData(): InstanceData {
        const result = getInstanceData(store, handle);
        if (result.tag === "Err") {
            throw new Error(result.content.map((issue) => issue.message).join("\n"));
        }
        return result.content.value;
    }

    const validator = createInstanceValidator(schema, store, handle);

    /** Operate against whatever judgments elaborate, even for a partially
    valid schema. Operations report addressing failures as Results; thrown
    exceptions still propagate. */
    async function withElaboratedSchema<T>(
        operation: (model: ElaboratedModel<S>) => Result<T>,
    ): Promise<Result<T>> {
        return operation((await schema.validate()).model);
    }

    function deleteStoredRows(rows: ReadonlyArray<{ tableId: string; rowId: string }>): void {
        store.changeDocument(handle, (document: Document): void => {
            const instanceDocument: InstanceDocument = document as InstanceDocument;
            for (const { tableId, rowId } of rows) {
                const table: InstanceDocument["tables"][string] | undefined =
                    instanceDocument.tables[tableId];
                if (table === undefined) {
                    continue;
                }
                delete table.rows[rowId];
                table.rowOrder = table.rowOrder.filter(
                    (storedRowId: string): boolean => storedRowId !== rowId,
                );
            }
        });
    }

    const reader: InstanceReader<S> = {
        ref: Object.freeze({ ...store.getDocumentRef(handle) }),
        shape: schema.shape,
        data: currentData,
        get title(): string {
            return currentData().name;
        },
        dump(): InstanceDocument {
            return structuredClone(store.getDocumentSnapshot(handle)) as InstanceDocument;
        },
        validate: validator.validate,
        onChange(callback: () => void): () => void {
            const unsubscribeInstance: () => void = store.subscribe(handle, callback);
            const unsubscribeSchema: () => void = schema.onChange(callback);
            return scope.track((): void => {
                unsubscribeInstance();
                unsubscribeSchema();
            });
        },
        onValidate: (callback) => scope.track(validator.onValidate(callback)),
        dispose: scope.dispose,
    };

    const writer: InstanceWriter<Handle, Version> = {
        update(patch: Partial<{ title: string }>): void {
            if (patch.title !== undefined) {
                store.changeDocument(handle, (document: Document): void => {
                    (document as InstanceDocument).name = patch.title as string;
                });
            }
        },
        async addRow(table, { label, values = {} } = {}) {
            const result = await withElaboratedSchema((model) =>
                addInstanceRowsToStore(shape, store, handle, model, [
                    { table, label, values: [values] },
                ]),
            );
            if (result.tag === "Err") {
                return result;
            }
            const row = result.content[0];
            return row === undefined
                ? {
                      tag: "Err",
                      content: [{ message: "Adding one row did not return a row" }],
                  }
                : { tag: "Ok", content: row };
        },
        addRows(additions) {
            return withElaboratedSchema((model) =>
                addInstanceRowsToStore(
                    shape,
                    store,
                    handle,
                    model,
                    additions.map(({ table, label, values }) => ({
                        table,
                        label,
                        values: values ?? [{}],
                    })),
                ),
            );
        },
        updateRow(row, { label, values = {} } = {}) {
            return writer.updateRows([
                { row, ...(label === undefined ? {} : { label }), values: [values] },
            ]);
        },
        updateRows(updates) {
            return withElaboratedSchema((model) =>
                updateInstanceFieldsByLabelInStore(shape, store, handle, model, updates),
            );
        },
        set(row, morphism, value) {
            return withElaboratedSchema((model) =>
                updateInstanceFieldByIdInStore(shape, store, handle, model, row, morphism, value),
            );
        },
        deleteRow(tableId: string, rowId: string): void {
            deleteStoredRows([{ tableId, rowId }]);
        },
        deleteRows(rows: ReadonlyArray<{ tableId: string; rowId: string }>): void {
            deleteStoredRows(rows);
        },
        deleteOrphanedTable(tableId) {
            return withElaboratedSchema((model) =>
                deleteOrphanedTableFromStore(shape, store, handle, model, tableId),
            );
        },
        deleteOrphanedColumn(tableId, fieldId) {
            return withElaboratedSchema((model) =>
                deleteOrphanedFieldFromStore(shape, store, handle, model, tableId, fieldId),
            );
        },
        revert(commit: Commit<Handle, Version>): void {
            const change = commit.documents.get(instance);
            if (change === undefined) {
                throw new Error("The instance's document was not part of the commit.");
            }
            store.revertCommit(handle, change);
        },
    };
    const instance = registerDocument(
        store,
        handle,
        configureDocumentWithAccess(reader, writer, store.getDocumentAccess(handle)),
    );
    return instance;
}
