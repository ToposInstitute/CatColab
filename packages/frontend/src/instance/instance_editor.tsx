import { createInstanceValidationView } from "catcolab-documents-solid";
import { createEffect, createMemo, Index, onCleanup, Show } from "solid-js";

import { assertWritableDocument, type Result, type TableIssue } from "catcolab-documents";
import { type FocusHandle, Spinner, TableEditor, useChildFocus } from "catcolab-ui-components";
import type { ApiInstance } from "./live_doc_compatibility";
import { useTableList } from "./table_list";

import styles from "./instance_editor.module.css";

/** Editor for the data instance of a model. */
export function InstanceEditor(props: {
    instance: ApiInstance;
    refId: string;
    focus: FocusHandle;
}) {
    // oxlint-disable-next-line solid/reactivity -- The editor is keyed on the instance.
    const validation = createInstanceValidationView(props.instance);

    // Wait for the first schema validation before rendering tables.
    const ready = () => validation() !== undefined;

    const issues = createMemo(() => validation()?.issues ?? []);
    const tables = createMemo(() => validation()?.tables ?? []);

    const tableList = useTableList();
    createEffect(() => {
        if (ready()) {
            const refId = props.refId;
            tableList.setTables(
                refId,
                tables().map(({ id, label }) => ({ id, label })),
            );
            onCleanup(() => tableList.setTables(refId, undefined));
        }
    });

    const visibleTables = createMemo(() =>
        tables().filter((table) => tableList.isVisible(props.refId, table.id)),
    );

    const issuesForTable = (tableId: string): TableIssue[] =>
        issues().filter((issue) => issue.path[0] === tableId && issue.issueType !== "MissingValue");

    // oxlint-disable-next-line solid/reactivity -- Focus handles are stable for a mounted editor.
    const focus = useChildFocus<string>(props.focus);

    const logError = (action: string) => (result: Result<unknown>) => {
        if (result.tag === "Err") {
            console.warn(`Failed to ${action}:`, result.content);
        }
    };

    const writableInstance = () => {
        const instance = props.instance;
        assertWritableDocument(instance);
        return instance;
    };

    return (
        <div class={styles.editor}>
            <Show when={ready()} fallback={<Spinner />}>
                <Show
                    when={tables().length > 0}
                    fallback={<p class={styles.empty}>This model has no tables.</p>}
                >
                    <Show
                        when={visibleTables().length > 0}
                        fallback={
                            <p class={styles.empty}>
                                All tables are hidden. Select a table in the sidebar to show it.
                            </p>
                        }
                    >
                        <div class={styles.tables}>
                            <Index each={visibleTables()}>
                                {(table) => (
                                    <TableEditor
                                        table={table()}
                                        allTables={tables()}
                                        readOnly={props.instance.access !== "writable"}
                                        issues={issuesForTable(table().id)}
                                        focus={focus.childFocus(table().id)}
                                        onHide={() => tableList.hide(props.refId, table().id)}
                                        onSetField={(row, header, value) =>
                                            void writableInstance()
                                                .set(row, header, value)
                                                .then(logError("set field"))
                                        }
                                        onSetRowLabel={(row, label) =>
                                            void writableInstance()
                                                .updateRow(row, { label })
                                                .then(logError("set row label"))
                                        }
                                        onAddRow={() =>
                                            void writableInstance()
                                                .addRow(table())
                                                .then(logError("add row"))
                                        }
                                        onDeleteRow={(row) =>
                                            writableInstance().deleteRow(table().id, row.id)
                                        }
                                        onDeleteOrphanedTable={() =>
                                            void writableInstance()
                                                .deleteOrphanedTable(table().id)
                                                .then(logError("delete table"))
                                        }
                                        onDeleteOrphanedColumn={(header) =>
                                            void writableInstance()
                                                .deleteOrphanedColumn(table().id, header.id)
                                                .then(logError("delete column"))
                                        }
                                    />
                                )}
                            </Index>
                        </div>
                    </Show>
                </Show>
            </Show>
        </div>
    );
}
