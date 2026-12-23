/* This code is expected to be replaced by catlog implementations in the future once a commitment to the mathematical account of instances has been made. */

import type * as DocumentTypes from "catcolab-document-types";
import type { DocumentStore } from "../document-store";
import type { ModelDocument } from "../model/document";
import type { Notebook, NotebookReader } from "../model/document";
import type { ModelValidation } from "../model/elaborated-model";
import { isSingleObjectEndpoint } from "../model/endpoint";
import { assertInstanceCapableShape, type Shape } from "../shape";
import { parseInstanceData, type InstanceData } from "./data";
import type { InstanceValidation } from "./document";
import { validatePathEquations } from "./equation-validation";
import {
    instanceTablesFromModel,
    indexInstanceTables,
    readInstancePath,
    tablesWithOrphanedData,
    findUnsupportedEndpoints,
} from "./table-methods";

export { atomicTypeOfAttributeType } from "./atomic-types";
import type { FieldPath, TableFieldIssue, TableIssue, UnsupportedEndpointIssue } from "./errors";
import type { InstanceTable, LiteralType, TableHeader } from "./tables";

/** Current-document validation and change callbacks for an instance. */
export interface InstanceValidator<S extends Shape = Shape> {
    validate(): Promise<InstanceValidation<S>>;
    onValidate(callback: (validation: InstanceValidation<S>) => void): () => void;
}

/** Combine schema validation with the current instance document. */
export function createInstanceValidator<Handle, S extends Shape, Version>(
    schema: NotebookReader<S, ModelDocument> | Notebook<S, ModelDocument, Handle, Version>,
    store: DocumentStore<Handle, Version>,
    handle: Handle,
): InstanceValidator<S> {
    const shape = schema.shape;
    assertInstanceCapableShape(shape);
    const instanceShape = shape;

    function validateInstance(schemaValidation: ModelValidation<S>): InstanceValidation<S> {
        const parsed = parseInstanceData(store.getDocumentSnapshot(handle));
        const data = parsed.tag === "Err" ? undefined : parsed.content.value;
        const storedTables = indexInstanceTables(data?.tables ?? []);
        const structuralIssues =
            parsed.tag === "Err"
                ? parsed.content.map((issue) => ({
                      message: `Cannot parse instance document (${issue.path.map(String).join(".")}): ${issue.message}`,
                      path: [],
                  }))
                : parsed.content.issues.map((issue) => ({
                      message: issue.message,
                      path: issue.path.slice(1),
                  }));

        const schemaTables = instanceTablesFromModel(
            instanceShape,
            storedTables,
            schemaValidation.model,
        );
        const tables = tablesWithOrphanedData(storedTables, schemaTables);
        const issues = [
            ...structuralIssues.map((issue) => ({
                message: issue.message,
                path: issue.path,
                issueType: "MalformedDocument" as const,
            })),
            ...findUnsupportedEndpoints(schemaValidation.model).map(
                ({ morphism, side }): UnsupportedEndpointIssue => ({
                    message: `Morphism \`${morphism.label.join(".")}\` has a ${side} that is not a single object and is ignored`,
                    path: isSingleObjectEndpoint(morphism.from) ? [morphism.from.id] : [],
                    issueType: "UnsupportedEndpoint",
                    morphismId: morphism.id,
                }),
            ),
            ...(data === undefined ? [] : validateInstanceTables(data, schemaTables)),
            ...validatePathEquations(tables, schemaValidation.model),
        ];
        const validation: InstanceValidation<S> = {
            modelValidation: schemaValidation,
            tables,
            issues,
            get: (path) => readInstancePath(storedTables, tables, path),
        };
        return validation;
    }

    return {
        async validate() {
            return validateInstance(await schema.validate());
        },
        onValidate(callback) {
            let active = true;
            let latestModelValidation: ModelValidation<S> | undefined;

            function notify(validation: InstanceValidation<S>): void {
                if (active) {
                    callback(validation);
                }
            }

            const unsubscribeInstance = store.subscribe(handle, () => {
                if (latestModelValidation !== undefined) {
                    notify(validateInstance(latestModelValidation));
                }
            });
            const unsubscribeSchema = schema.onValidate((modelValidation) => {
                latestModelValidation = modelValidation;
                notify(validateInstance(modelValidation));
            });

            return () => {
                active = false;
                unsubscribeInstance();
                unsubscribeSchema();
            };
        },
    };
}

/** Compare stored data with tables derived from an elaborated schema model.

Stored tables without a schema entity report a single `OrphanedTable` issue;
their rows are not validated further. */
export function validateInstanceTables(
    data: InstanceData,
    tables: ReadonlyArray<InstanceTable>,
): TableIssue[] {
    const tableById = new Map(tables.map((table) => [table.id, table]));
    const rowTables = new Map<string, Set<string>>();

    for (const { id: tableId, rows } of data.tables) {
        for (const { id: rowId } of rows) {
            const tables = rowTables.get(rowId) ?? new Set<string>();
            tables.add(tableId);
            rowTables.set(rowId, tables);
        }
    }

    const issues: TableIssue[] = [];
    for (const { id: tableId, rows } of data.tables) {
        const table = tableById.get(tableId);
        if (table === undefined) {
            issues.push({
                message: `Table \`${tableId}\` does not exist in the schema`,
                path: [tableId],
                issueType: "OrphanedTable",
            });
            continue;
        }
        const headerById = new Map(table.headers.map((header) => [header.id, header]));
        for (const row of rows) {
            const rowId = row.id;
            for (const header of table.headers) {
                if (header.type.tag === "Unknown") {
                    continue;
                }
                const fieldId = header.id;
                const path = fieldPath(tableId, rowId, fieldId);
                const value = row.fields[fieldId] ?? "Null";
                if (value === "Null") {
                    issues.push({
                        message: `\`${header.label}\` in table \`${table.label}\` is missing a value`,
                        path,
                        issueType: "MissingValue",
                    });
                    continue;
                }
                if (header.type.tag === "RowRef") {
                    if (!isStoredRowRef(value)) {
                        issues.push(mistypedLiteralIssue(table, header, path));
                        continue;
                    }
                    const containingTables = rowTables.get(value.RowRef);
                    if (containingTables === undefined) {
                        issues.push({
                            message: `\`${header.label}\` refers to a row that no longer exists`,
                            path,
                            issueType: "DanglingRowRef",
                        });
                    } else if (!containingTables.has(header.type.content.id)) {
                        const actualTableId = containingTables.values().next().value as
                            | string
                            | undefined;
                        let actualLabel = "";
                        if (actualTableId !== undefined) {
                            actualLabel = tableById.get(actualTableId)?.label ?? actualTableId;
                        }
                        const targetLabel =
                            tableById.get(header.type.content.id)?.label ?? header.type.content.id;
                        issues.push({
                            message: `\`${header.label}\` must be a row of table \`${targetLabel}\` (was a row of table \`${actualLabel}\`)`,
                            path,
                            issueType: "MistypedRowRef",
                        });
                    }
                } else if (!storedValueMatchesLiteralType(value, header.type.tag)) {
                    issues.push(mistypedLiteralIssue(table, header, path));
                }
            }
            for (const fieldId of Object.keys(row.fields)) {
                const header = headerById.get(fieldId);
                if (header !== undefined && header.type.tag !== "Unknown") {
                    continue;
                }
                issues.push({
                    message: `Field \`${fieldId}\` in table \`${table.label}\` does not exist in the schema`,
                    path: fieldPath(tableId, rowId, fieldId),
                    issueType: "OrphanedField",
                });
            }
        }
    }
    return issues;
}

function fieldPath(tableId: string, rowId: string, fieldId: string): FieldPath {
    return [tableId, "rows", rowId, "fields", fieldId];
}

function isStoredRowRef(value: DocumentTypes.FieldValue): value is { RowRef: string } {
    return value !== "Null" && "RowRef" in value;
}

function storedValueMatchesLiteralType(
    value: Exclude<DocumentTypes.FieldValue, "Null">,
    type: LiteralType,
): boolean {
    switch (type) {
        case "Bool":
            return "Bool" in value && typeof value.Bool === "boolean";
        case "Int":
            return "Int" in value && Number.isInteger(value.Int);
        case "Float":
            return "Float" in value && Number.isFinite(value.Float);
        case "String":
            return "String" in value && typeof value.String === "string";
    }
}

function mistypedLiteralIssue(
    table: InstanceTable,
    header: TableHeader,
    path: FieldPath,
): TableFieldIssue {
    return {
        message: `\`${header.label}\` in table \`${table.label}\` does not have type ${header.type.tag}`,
        path,
        issueType: "MistypedLiteral",
    };
}
