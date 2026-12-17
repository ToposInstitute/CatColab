import { getReorderDestinationIndex } from "@atlaskit/pragmatic-drag-and-drop-hitbox/util/get-reorder-destination-index";
import { monitorForElements } from "@atlaskit/pragmatic-drag-and-drop/element/adapter";
import type { DocHandle, Prop } from "@automerge/automerge-repo";
import Popover from "@corvu/popover";
import { makeEventListener } from "@solid-primitives/event-listener";
import ListPlus from "lucide-solid/icons/list-plus";
import {
    type Component,
    createEffect,
    createSignal,
    For,
    type JSX,
    Match,
    onCleanup,
    Show,
    Switch,
    untrack,
} from "solid-js";
import invariant from "tiny-invariant";

import { Nb } from "catcolab-document-methods";
import type { Cell, Notebook, Uuid } from "catcolab-document-types";
import type { Notebook as ModelNotebook } from "catcolab-documents";
import {
    type Completion,
    Completions,
    type CompletionsRef,
    type FocusHandle,
    IconButton,
    type KbdKey,
    keyEventHasModifier,
    type ModifierKey,
    useChildFocus,
} from "catcolab-ui-components";
import { removeProxyAndCopy } from "../util/remove_proxy_and_copy";
import {
    type CellActions,
    type CellDragData,
    type FormalCellEditorProps,
    isCellDragData,
    NotebookCell,
    RichTextCellEditor,
} from "./notebook_cell";

import "./notebook_editor.css";

/** Identifies which create-cell popover, if any, the editor wants open.

Either the id of an existing cell (open the "create below" popover anchored to
that cell) or `"append"` (open the popover for the end-of-notebook button).
 */
type CreatePopoverTarget = Uuid | "append" | null;

/** Constructor for a cell in a notebook.

A notebook knows how to edit cells, but without cell constructors, it wouldn't
know how to create them!
 */
export type CellConstructor<T> = {
    /** Name of cell constructor, usually naming the cell type. */
    name: string;

    /** Tooltip-length description of cell constructor. */
    description?: string;

    /** Keyboard shortcut to invoke the constructor. */
    shortcut?: KbdKey[];

    /** Called to construct a new cell. */
    construct: () => Cell<T>;
};

/** Notebook editor based on Automerge.

A notebook has two types of cells:

1. Rich text cells, with state managed by Automerge and ProseMirror
   independently of Solid's own state management
2. Formal content cells, with state inside a Solid Store connected to Automerge

Rich text cells are the same in all notebooks, whereas formal cells are handled
by custom components supplied to the notebook.
 */
export function NotebookEditor<T>(props: {
    handle: DocHandle<unknown>;
    path: Prop[];
    notebook: Notebook<T>;
    changeNotebook: (f: (nb: Notebook<T>) => void) => void;
    reorder?: Pick<ModelNotebook, "moveUp" | "moveDown" | "moveTo"> | false;

    formalCellEditor: Component<FormalCellEditorProps<T>>;
    cellConstructors?: CellConstructor<T>[];
    cellLabel?: (content: T) => string | undefined;
    focus: FocusHandle;

    /** Called to duplicate an existing cell.

    If omitted, a deep copy is performed.
     */
    duplicateCell?: (content: T) => T;
}) {
    // oxlint-disable-next-line solid/reactivity -- Focus handles are stable for a mounted notebook.
    const cellFocus = useChildFocus<Uuid>(props.focus);
    const [currentDropTarget, setCurrentDropTarget] = createSignal<string | null>(null);

    // Which create-cell popover (if any) the editor has requested to open.
    // The popover itself is rendered by the cell (or end-of-notebook button) it
    // is anchored to, so positioning is automatic.
    const [createPopoverTarget, setCreatePopoverTarget] = createSignal<CreatePopoverTarget>(null);

    // cellOrder and cellContents can be briefly inconsistent.
    const cellOrder = () =>
        props.notebook.cellOrder.filter((cellId) => props.notebook.cellContents[cellId]);

    // Set up commands and their keyboard shortcuts.
    const insertCommands = (): Completion[] =>
        cellConstructors().map((cc) => {
            const { name, description, shortcut } = cc;
            return {
                name,
                description,
                shortcut: shortcut && [cellShortcutModifier, ...shortcut],
                onComplete: () => {
                    const activeCellId = cellFocus.activeChild();
                    const activeIndex = activeCellId ? cellOrder().indexOf(activeCellId) : -1;
                    const cellIndex =
                        activeIndex >= 0
                            ? Math.min(activeIndex + 1, cellOrder().length)
                            : cellOrder().length;
                    const newCell = cc.construct();
                    props.changeNotebook((nb) => {
                        Nb.insertCellAtIndex(nb, newCell, cellIndex);
                    });
                    // Defer so the popover fully closes before we focus the new cell.
                    requestAnimationFrame(() => cellFocus.setActiveChild(newCell.id));
                },
            };
        });

    const cellConstructors = (): CellConstructor<T>[] => [
        {
            name: "Text",
            description: "Start writing text",
            shortcut: ["T"],
            construct: () => Nb.newRichTextCell(),
        },
        ...(props.cellConstructors ?? []),
    ];

    /** Completions for creating a new cell below position `i`. */
    const createBelowCommands = (i: number): Completion[] =>
        cellConstructors().map((cc) => {
            const { name, description, shortcut } = cc;
            return {
                name,
                description,
                shortcut: shortcut && [cellShortcutModifier, ...shortcut],
                onComplete: () => {
                    const index = i + 1;
                    const newCell = cc.construct();
                    props.changeNotebook((nb) => {
                        Nb.insertCellAtIndex(nb, newCell, index);
                    });
                    // Defer so the popover fully closes before we focus the new cell.
                    requestAnimationFrame(() => cellFocus.setActiveChild(newCell.id));
                },
            };
        });

    /** Completions for appending a new cell at the end. */
    const appendCommands = (): Completion[] =>
        cellConstructors().map((cc) => {
            const { name, description, shortcut } = cc;
            return {
                name,
                description,
                shortcut: shortcut && [cellShortcutModifier, ...shortcut],
                onComplete: () => {
                    const newCell = cc.construct();
                    props.changeNotebook((nb) => {
                        Nb.appendCell(nb, newCell);
                    });
                    // Defer so the popover fully closes before we focus the new cell.
                    requestAnimationFrame(() => cellFocus.setActiveChild(newCell.id));
                },
            };
        });

    makeEventListener(window, "keydown", (evt) => {
        if (!props.focus.hasFocus()) {
            return;
        }
        if (keyEventHasModifier(evt, cellShortcutModifier)) {
            for (const command of insertCommands()) {
                const key = command.shortcut?.at(-1);
                if (key && evt.key.toUpperCase() === key) {
                    command.onComplete?.();
                    return evt.preventDefault();
                }
            }
        }
        if (
            (evt.shiftKey && evt.key === "Enter") ||
            (keyEventHasModifier(evt, cellShortcutModifier) && evt.key === "Enter")
        ) {
            // Capture the active cell *before* focus changes, then ask the
            // appropriate cell (or the end-of-notebook button) to open its
            // create-cell popover. The popover is rendered by that anchor, so
            // it is positioned automatically and doesn't require any DOM
            // queries here.
            const cellId = cellFocus.activeChild();
            setCreatePopoverTarget(cellId ?? "append");
            evt.preventDefault();
            // Stop the same event from reaching `CellTypePopover`'s window
            // keydown listener, which would otherwise see the popover as
            // already open and treat this Enter as confirming the first
            // completion (creating a rich-text cell immediately).
            evt.stopImmediatePropagation();
            return;
        }
    });

    // Set up drag and drop for notebook cells. Each cell reports to the
    // notebook whether it is the current drop target. Only the drop action is
    // handled here.
    createEffect(() => {
        const cleanup = monitorForElements({
            canMonitor({ source }) {
                return (
                    props.reorder !== false &&
                    isCellDragData(source.data) &&
                    cellOrder().some((cellId) => cellId === source.data.cellId)
                );
            },
            onDrop({ location, source }) {
                const target =
                    location.current.dropTargets[0] ??
                    (currentDropTarget() ? { data: { cellId: currentDropTarget() } } : null);
                if (!(target && isCellDragData(source.data))) {
                    setCurrentDropTarget(null);
                    return;
                }
                const targetData = target.data as CellDragData;
                if (!targetData.cellId) {
                    setCurrentDropTarget(null);
                    return;
                }
                const [sourceId, targetId] = [source.data.cellId, targetData.cellId];
                const nb = props.notebook;
                const sourceIndex = nb.cellOrder.indexOf(sourceId);
                const targetIndex = nb.cellOrder.indexOf(targetId);
                if (sourceIndex < 0 || targetIndex < 0) {
                    setCurrentDropTarget(null);
                    return;
                }
                const finalIndex = getReorderDestinationIndex({
                    startIndex: sourceIndex,
                    indexOfTarget: targetIndex,
                    closestEdgeOfTarget: sourceIndex < targetIndex ? "bottom" : "top",
                    axis: "vertical",
                });
                const reorder = props.reorder;
                if (reorder === undefined) {
                    props.changeNotebook((nb) => {
                        Nb.moveCellByIndex(nb, sourceIndex, finalIndex);
                    });
                } else if (reorder) {
                    reorder.moveTo({ id: sourceId }, finalIndex);
                }
                setCurrentDropTarget(null);
            },
        });
        onCleanup(cleanup);
    });

    return (
        <div class="notebook">
            <Show when={cellOrder().length === 0}>
                <div class="notebook-cell-placeholder">
                    <CellTypePopover
                        completions={appendCommands()}
                        focus={props.focus}
                        open={createPopoverTarget() === "append"}
                        onOpenChange={(open) => setCreatePopoverTarget(open ? "append" : null)}
                    >
                        <ListPlus />
                    </CellTypePopover>
                    <span>Click button or press Shift-Enter to create a cell</span>
                </div>
            </Show>
            <ul class="notebook-cells">
                <For each={cellOrder()}>
                    {(cellId, i) => {
                        const focus = () => cellFocus.childFocus(cellId);

                        const cellActions: CellActions = {
                            activateAbove() {
                                if (i() > 0) {
                                    cellFocus.setActiveChild(cellOrder()[i() - 1] ?? null);
                                }
                            },
                            activateBelow() {
                                if (i() < Nb.numCells(props.notebook) - 1) {
                                    cellFocus.setActiveChild(cellOrder()[i() + 1] ?? null);
                                }
                            },
                            deleteBackward() {
                                const index = i();
                                const nextActiveId = cellOrder()[index - 1] ?? null;
                                props.changeNotebook((nb) => {
                                    Nb.deleteCellAtIndex(nb, index);
                                });
                                cellFocus.setActiveChild(nextActiveId);
                            },
                            deleteForward() {
                                const index = i();
                                const nextActiveId =
                                    cellOrder()[index + 1] ?? cellOrder()[index - 1] ?? null;
                                props.changeNotebook((nb) => {
                                    Nb.deleteCellAtIndex(nb, index);
                                });
                                cellFocus.setActiveChild(nextActiveId);
                            },
                            moveUp() {
                                const reorder = props.reorder;
                                if (reorder === undefined) {
                                    props.changeNotebook((nb) => {
                                        Nb.moveCellUp(nb, untrack(i));
                                    });
                                } else if (reorder) {
                                    reorder.moveUp({ id: cellId });
                                }
                            },
                            moveDown() {
                                const reorder = props.reorder;
                                if (reorder === undefined) {
                                    props.changeNotebook((nb) => {
                                        Nb.moveCellDown(nb, untrack(i));
                                    });
                                } else if (reorder) {
                                    reorder.moveDown({ id: cellId });
                                }
                            },
                        };

                        const cell = props.notebook.cellContents[cellId];
                        invariant(cell, `Failed to find contents for cell '${cellId}'`);

                        if (cell.tag !== "rich-text") {
                            // oxlint-disable-next-line solid/reactivity -- event handler
                            cellActions.duplicate = () => {
                                const index = i();
                                const plainCell = removeProxyAndCopy(cell);
                                const newCell = Nb.duplicateCell(plainCell, props.duplicateCell);
                                // oxlint-disable-next-line solid/reactivity -- event handler
                                props.changeNotebook((nb) => {
                                    Nb.insertCellAtIndex(nb, newCell, index + 1);
                                });
                                cellFocus.setActiveChild(newCell.id);
                            };
                        }

                        return (
                            <li>
                                <NotebookCell
                                    cellId={cell.id}
                                    index={i()}
                                    focus={focus()}
                                    actions={cellActions}
                                    canReorder={props.reorder !== false}
                                    tag={
                                        cell.tag === "formal"
                                            ? props.cellLabel?.(cell.content)
                                            : undefined
                                    }
                                    createCompletions={createBelowCommands(i())}
                                    popoverOpen={createPopoverTarget() === cellId}
                                    setPopoverOpen={(open) =>
                                        setCreatePopoverTarget(open ? cellId : null)
                                    }
                                    currentDropTarget={currentDropTarget()}
                                    setCurrentDropTarget={setCurrentDropTarget}
                                >
                                    <Switch>
                                        <Match when={cell.tag === "rich-text"}>
                                            <RichTextCellEditor
                                                cellId={cell.id}
                                                handle={props.handle}
                                                path={[...props.path, "cellContents", cell.id]}
                                                focus={focus()}
                                                actions={cellActions}
                                            />
                                        </Match>
                                        <Match when={cell.tag === "formal" ? cell : undefined}>
                                            {(formalCell) => (
                                                <props.formalCellEditor
                                                    content={formalCell().content}
                                                    changeContent={(f) =>
                                                        props.changeNotebook((nb) =>
                                                            Nb.mutateCellContentById(
                                                                nb,
                                                                cell.id,
                                                                f,
                                                            ),
                                                        )
                                                    }
                                                    focus={focus()}
                                                    actions={cellActions}
                                                />
                                            )}
                                        </Match>
                                    </Switch>
                                </NotebookCell>
                            </li>
                        );
                    }}
                </For>
            </ul>
            <Show when={cellOrder().length > 0}>
                <div class="notebook-cell-placeholder">
                    <CellTypePopover
                        completions={appendCommands()}
                        focus={props.focus}
                        tooltip="Create a new cell"
                        open={createPopoverTarget() === "append"}
                        onOpenChange={(open) => setCreatePopoverTarget(open ? "append" : null)}
                    >
                        <ListPlus />
                    </CellTypePopover>
                </div>
            </Show>
        </div>
    );
}

/** A button that opens a popover with cell type completions.

The open state can either be managed internally (default) or controlled by the
parent via the `open` and `onOpenChange` props. When the popover is open, this
component handles keyboard navigation of the completions list (Arrow
Up/Down to move, Enter to select, Escape to close).
 */
export function CellTypePopover(props: {
    completions: Completion[];
    focus?: FocusHandle;
    tooltip?: string;
    /** Whether the button is visible. Defaults to `true`. The button always
        remains visible while the popover is open. */
    showButton?: boolean;
    /** Controlled open state. If omitted, the popover manages its own state. */
    open?: boolean;
    /** Called when the open state should change. */
    onOpenChange?: (open: boolean) => void;
    children: JSX.Element;
}) {
    const [internalOpen, setInternalOpen] = createSignal(false);
    const isOpen = () => props.open ?? internalOpen();
    const setIsOpen = (open: boolean) => {
        setInternalOpen(open);
        props.onOpenChange?.(open);
    };

    const [completionsRef, setCompletionsRef] = createSignal<CompletionsRef>();

    // While open, take over the relevant keys for keyboard navigation. We
    // listen on the window because focus may be elsewhere (e.g. the cell
    // editor that triggered Shift-Enter).
    makeEventListener(window, "keydown", (evt) => {
        if (!isOpen()) {
            return;
        }
        if (props.focus && !props.focus.hasFocus()) {
            return;
        }
        const ref = completionsRef();
        if (evt.key === "ArrowDown") {
            ref?.nextPresumptive();
            return evt.preventDefault();
        }
        if (evt.key === "ArrowUp") {
            ref?.previousPresumptive();
            return evt.preventDefault();
        }
        if (evt.key === "Enter") {
            ref?.selectPresumptive();
            return evt.preventDefault();
        }
        if (evt.key === "Escape") {
            setIsOpen(false);
            return evt.preventDefault();
        }
    });

    return (
        <Popover
            open={isOpen()}
            onOpenChange={setIsOpen}
            placement="bottom-start"
            floatingOptions={{ flip: true }}
            restoreFocus={false}
        >
            <Popover.Anchor as="span">
                <IconButton
                    onClick={() => setIsOpen(true)}
                    tooltip={props.tooltip}
                    style={{
                        visibility: (props.showButton ?? true) || isOpen() ? "visible" : "hidden",
                    }}
                >
                    {props.children}
                </IconButton>
            </Popover.Anchor>
            <Popover.Portal>
                <Popover.Content class="popup">
                    <Completions
                        completions={props.completions}
                        ref={setCompletionsRef}
                        onComplete={() => setIsOpen(false)}
                    />
                </Popover.Content>
            </Popover.Portal>
        </Popover>
    );
}

/** Modifier key to use in keyboard shortcuts for cell constructors.

The choice is platform-specific: On Mac, the Alt/Option key remaps keys, so we
use Control, whereas on other platforms Control tends to be already bound in
other shortcuts, so we Alt.
 */
const cellShortcutModifier: ModifierKey = navigator.userAgent.includes("Mac") ? "Control" : "Alt";
