import { next as Automerge } from "@automerge/automerge";
import Resizable, { type ContextValue } from "@corvu/resizable";
import { makeEventListener } from "@solid-primitives/event-listener";
import { Title } from "@solidjs/meta";
import { useLocation, useNavigate, useParams, useSearchParams } from "@solidjs/router";
import BotMessageSquare from "lucide-solid/icons/bot-message-square";
import ChevronsRight from "lucide-solid/icons/chevrons-right";
import CopyIcon from "lucide-solid/icons/copy";
import History from "lucide-solid/icons/history";
import Maximize2 from "lucide-solid/icons/maximize-2";
import RotateCcw from "lucide-solid/icons/rotate-ccw";
import {
    createEffect,
    createMemo,
    createResource,
    createSignal,
    Match,
    Show,
    Switch,
    useContext,
} from "solid-js";
import invariant from "tiny-invariant";

import type { DocumentType } from "catcolab-document-types";
import { serializeAutomergeDocument } from "catcolab-document-types";
import {
    Button,
    type FocusHandle,
    IconButton,
    keyEventHasModifier,
    primaryModifier,
    ResizableHandle,
    rootFocus,
    useChildFocus,
    WarningBanner,
} from "catcolab-ui-components";
import type { Document } from "catlog-wasm";
import { getLiveAnalysis, type LiveAnalysisDoc } from "../analysis";
import { AnalysisNotebookEditor } from "../analysis/analysis_editor";
import { AnalysisInfo } from "../analysis/analysis_info";
import {
    type Api,
    type ApiBinder,
    type DocRef,
    type LiveDocWithRef,
    documentTypeLabel,
    useApi,
    useBinder,
} from "../api";
import { getLiveDiagram, type LiveDiagramDoc } from "../diagram";
import { DiagramNotebookEditor } from "../diagram/diagram_editor";
import { DiagramInfo } from "../diagram/diagram_info";
import { InstanceEditor } from "../instance/instance_editor";
import { InstanceInfo } from "../instance/instance_info";
import { getLiveInstance, type LiveInstanceDoc } from "../instance/live_doc_compatibility";
import { createTableList, TableListContext } from "../instance/table_list";
import {
    canOpenLLMConversationPane,
    getLiveLLMConversation,
    LLMConversationEditor,
    LLMConversationInfo,
    LLMConversationPane,
    type LiveLLMConversationDoc,
} from "../llm_conversation";
import { type LiveModelDoc, type ModelLibrary, ModelLibraryContext } from "../model";
import { ModelNotebookEditor } from "../model/model_editor";
import { ModelDocumentHead } from "../model/model_info";
import { DocumentBreadcrumbs, DocumentLoadingScreen } from "../page";
import { DocumentHead } from "../page/document_head";
import { SidebarLayout } from "../page/sidebar_layout";
import { PermissionsButton } from "../user";
import { isDocumentVisible, useUserSettings } from "../user/user_settings";
import { assertExhaustive } from "../util/assert_exhaustive";
import NotFoundPage from "./404_page";
import { DocRefIdContext } from "./context";
import { DocumentSidebar } from "./document_page_sidebar";
import { HistorySidebar } from "./history_sidebar";
import { useSnapshotHistory } from "./use_snapshot_history";

import "./document_page.css";

type AnyLiveDoc =
    | LiveModelDoc
    | LiveDiagramDoc
    | LiveAnalysisDoc
    | LiveInstanceDoc
    | LiveLLMConversationDoc;

/** A Live*Document bundled with its backend DocRef.
 *
 * This type is used in UI contexts where we need both the live document
 * and its backend metadata.
 */
type AnyLiveDocWithRef = {
    liveDoc: AnyLiveDoc;
    docRef: DocRef;
};

// The initial size of the right panel in a split as a percentage of the total available width
const INITIAL_SPLIT_SIZE = 0.5;

export default function DocumentPage() {
    const api = useApi();
    const binder = useBinder();
    const models = useContext(ModelLibraryContext);
    invariant(models, "Must provide model library as context to page");

    const params = useParams();
    const location = useLocation();
    const navigate = useNavigate();
    const [searchParams, setSearchParams] = useSearchParams();
    const { settings } = useUserSettings();
    const documentIsVisible = (kind: string | undefined) =>
        kind === undefined || isDocumentVisible({ typeName: kind as DocumentType }, settings());
    const isSidePanelOpen = () =>
        !!params.subkind && !!params.subref && documentIsVisible(params.subkind);
    const paneFocus = useChildFocus<"primary" | "secondary" | "llmconversations">(rootFocus, {
        default: "primary",
    });
    const primaryPaneFocus = paneFocus.childFocus("primary");
    const secondaryPaneFocus = paneFocus.childFocus("secondary");
    const llmConversationsFocus = paneFocus.childFocus("llmconversations");
    const tableList = createTableList();

    // Redirect if primary and secondary refs match
    createEffect(() => {
        if (params.subref && params.ref === params.subref) {
            navigate(`/${params.kind}/${params.ref}${location.search}`, { replace: true });
        }
    });

    const [primaryLiveDoc, { refetch: refetchPrimaryDoc }] = createResource(
        () => (documentIsVisible(params.kind) ? params.ref : undefined),
        (refId) => getLiveDocument(refId, api, models, binder, params.kind as DocumentType),
    );

    createEffect(() => {
        const primary = primaryLiveDoc();
        if (
            params.kind !== "llmconversation" ||
            !primary ||
            primary.docRef.refId !== params.ref ||
            primary.liveDoc.type !== "llmconversation"
        ) {
            return;
        }

        const conversationRefId = primary.docRef.refId;
        const attachmentRefId = primary.liveDoc.liveDoc.doc.llmConversationOf._id;
        const attachmentType = primary.liveDoc.attachment.data().type;
        const query = new URLSearchParams(location.search);
        query.set("llmconversation", conversationRefId);
        navigate(`/${attachmentType}/${attachmentRefId}?${query}`, { replace: true });
    });

    const [secondaryLiveDoc, { refetch: refetchSecondaryDoc }] = createResource(
        () => {
            // Always return an object so fetcher runs and can clear the resource
            return {
                kind: params.subkind || null,
                ref: params.subref || null,
                primaryRef: params.ref,
                visible: documentIsVisible(params.subkind),
            };
        },
        async (source) => {
            // Return undefined to clear resource when there's no secondary in URL
            if (!source.kind || !source.ref || !source.visible) {
                return undefined;
            }

            // Prevent fetching right before redirect for matching refs (maximizing)
            if (source.ref === source.primaryRef) {
                return undefined;
            }

            return getLiveDocument(source.ref, api, models, binder, source.kind as DocumentType);
        },
    );

    const closeSidePanel = () => {
        paneFocus.setActiveChild("primary");
        navigate(`/${params.kind}/${params.ref}${location.search}`);
    };

    const maximizeSidePanel = () => {
        navigate(`/${params.subkind}/${params.subref}${location.search}`);
    };

    const [primaryHistoryOpen, setPrimaryHistoryOpen] = createSignal(false);
    const togglePrimaryHistorySidebar = () => setPrimaryHistoryOpen((v) => !v);
    const [secondaryHistoryOpen, setSecondaryHistoryOpen] = createSignal(false);
    const toggleSecondaryHistorySidebar = () => setSecondaryHistoryOpen((v) => !v);
    const selectedLLMConversationRefId = () => {
        const value = searchParams.llmconversation;
        return typeof value === "string" ? value : undefined;
    };
    const llmConversationsEnabled = () =>
        isDocumentVisible({ typeName: "llmconversation" }, settings());
    const [llmConversationsOpen, setLLMConversationsOpen] = createSignal(
        llmConversationsEnabled() && selectedLLMConversationRefId() !== undefined,
    );
    createEffect(() => {
        const selectedRefId = selectedLLMConversationRefId();
        const enabled = llmConversationsEnabled();
        if (selectedRefId !== undefined) {
            setLLMConversationsOpen(enabled);
        } else if (!enabled) {
            setLLMConversationsOpen(false);
        }
        if (settings() !== undefined && !enabled && selectedRefId !== undefined) {
            setSearchParams({ llmconversation: undefined }, { replace: true });
        }
    });
    const selectLLMConversation = (refId: string | undefined, replace = false) => {
        if (refId !== selectedLLMConversationRefId()) {
            setSearchParams({ llmconversation: refId }, { replace });
        }
    };
    const toggleLLMConversationPane = () => {
        const open = !llmConversationsOpen();
        if (!open) {
            (isSidePanelOpen() ? secondaryPaneFocus : primaryPaneFocus).setFocused(true);
            selectLLMConversation(undefined, true);
        } else {
            llmConversationsFocus.setFocused(true);
        }
        setLLMConversationsOpen(open);
    };

    const llmConversationDocuments = (): LiveDocWithRef[] => {
        const primaryCandidate = primaryLiveDoc();
        const secondaryCandidate = secondaryLiveDoc();
        const primary =
            primaryCandidate?.docRef.refId === params.ref ? primaryCandidate : undefined;
        const secondary =
            isSidePanelOpen() && secondaryCandidate?.docRef.refId === params.subref
                ? secondaryCandidate
                : undefined;
        return [primary, secondary]
            .filter((doc): doc is AnyLiveDocWithRef => doc !== undefined)
            .map(({ liveDoc, docRef }) => ({ liveDoc: liveDoc.liveDoc, docRef }));
    };
    const llmConversationCreationDocument = (): LiveDocWithRef | undefined => {
        if (isSidePanelOpen()) {
            const secondary = secondaryLiveDoc();
            if (secondary && secondary.docRef.refId === params.subref) {
                return { liveDoc: secondary.liveDoc.liveDoc, docRef: secondary.docRef };
            }
            return undefined;
        }
        const primary = primaryLiveDoc();
        if (primary && primary.docRef.refId === params.ref) {
            return { liveDoc: primary.liveDoc.liveDoc, docRef: primary.docRef };
        }
        return undefined;
    };
    const canOpenLLMConversations = () =>
        llmConversationsEnabled() &&
        (llmConversationsOpen() ||
            llmConversationDocuments().some((doc) =>
                canOpenLLMConversationPane(doc.liveDoc.doc, settings()),
            ));

    const [resizableContext, setResizableContext] = createSignal<ContextValue>();
    createEffect(() => {
        const context = resizableContext();
        if (isSidePanelOpen()) {
            // expand the second panel
            context?.expand(1);
        } else {
            paneFocus.setActiveChild("primary");
            // collapse the second panel
            context?.collapse(1);
            // Set the first panel to be the full size
            context?.resize(0, 1);
        }
    });

    const documentTitle = createMemo(() => {
        const primaryDoc = primaryLiveDoc();
        const appTitle = import.meta.env.VITE_APP_TITLE;
        if (!primaryDoc) {
            return appTitle;
        }

        const primaryDocName = primaryDoc.liveDoc.liveDoc.doc.name || "Untitled";
        const secondaryDoc = secondaryLiveDoc();

        if (secondaryDoc) {
            const secondaryDocName = secondaryDoc.liveDoc.liveDoc.doc.name || "Untitled";
            return `${primaryDocName} | ${secondaryDocName} - ${appTitle}`;
        }
        return `${primaryDocName} - ${appTitle}`;
    });

    return (
        <Show when={documentIsVisible(params.kind)} fallback={<NotFoundPage />}>
            <Title>{documentTitle()}</Title>
            <Show when={primaryLiveDoc()} fallback={<DocumentLoadingScreen />}>
                {(docWithRef) => (
                    <TableListContext.Provider value={tableList}>
                        <SidebarLayout
                            toolbarContents={
                                <SplitPaneToolbar
                                    doc={docWithRef().liveDoc}
                                    docRef={docWithRef().docRef}
                                    secondaryDoc={secondaryLiveDoc()?.liveDoc}
                                    secondaryDocRef={secondaryLiveDoc()?.docRef}
                                    panelSizes={resizableContext()?.sizes()}
                                    maximizeSidePanel={maximizeSidePanel}
                                    closeSidePanel={closeSidePanel}
                                    togglePrimaryHistorySidebar={togglePrimaryHistorySidebar}
                                    toggleSecondaryHistorySidebar={toggleSecondaryHistorySidebar}
                                    llmConversationsAvailable={canOpenLLMConversations()}
                                    llmConversationsOpen={llmConversationsOpen()}
                                    primaryPaneFocus={primaryPaneFocus}
                                    secondaryPaneFocus={secondaryPaneFocus}
                                />
                            }
                            sidebarContents={
                                <DocumentSidebar
                                    primaryDoc={{
                                        liveDoc: docWithRef().liveDoc.liveDoc,
                                        docRef: docWithRef().docRef,
                                    }}
                                    secondaryDoc={(() => {
                                        const secondary = secondaryLiveDoc();
                                        return secondary
                                            ? {
                                                  liveDoc: secondary.liveDoc.liveDoc,
                                                  docRef: secondary.docRef,
                                              }
                                            : undefined;
                                    })()}
                                    primaryPaneFocus={primaryPaneFocus}
                                    secondaryPaneFocus={secondaryPaneFocus}
                                    refetchPrimaryDoc={refetchPrimaryDoc}
                                    refetchSecondaryDoc={refetchSecondaryDoc}
                                />
                            }
                        >
                            <div class="document-workspace-layout">
                                <ResizablePanels
                                    primaryDoc={docWithRef().liveDoc}
                                    primaryDocRef={docWithRef().docRef}
                                    secondaryDoc={secondaryLiveDoc()}
                                    isSidePanelOpen={isSidePanelOpen()}
                                    closeSidePanel={closeSidePanel}
                                    refetchPrimaryDoc={refetchPrimaryDoc}
                                    refetchSecondaryDoc={refetchSecondaryDoc}
                                    setResizableContext={setResizableContext}
                                    primaryHistoryOpen={primaryHistoryOpen()}
                                    secondaryHistoryOpen={secondaryHistoryOpen()}
                                    primaryPaneFocus={primaryPaneFocus}
                                    secondaryPaneFocus={secondaryPaneFocus}
                                />
                                <Show when={canOpenLLMConversations()}>
                                    <div class="llm-conversation-drawer">
                                        <div class="llm-conversation-drawer-gutter">
                                            <button
                                                type="button"
                                                class="llm-conversation-drawer-tab"
                                                aria-expanded={llmConversationsOpen()}
                                                aria-label="Toggle LLM conversations"
                                                title="Toggle LLM conversations"
                                                onClick={toggleLLMConversationPane}
                                            >
                                                <BotMessageSquare size={30} />
                                            </button>
                                        </div>
                                        <Show when={llmConversationsOpen()}>
                                            <div
                                                class="llm-conversation-sidebar"
                                                onMouseDown={() =>
                                                    llmConversationsFocus.setFocused(true)
                                                }
                                                onFocusIn={() =>
                                                    llmConversationsFocus.setFocused(true)
                                                }
                                            >
                                                <LLMConversationPane
                                                    documents={llmConversationDocuments()}
                                                    createOn={llmConversationCreationDocument()}
                                                    selectedRefId={selectedLLMConversationRefId()}
                                                    onSelect={selectLLMConversation}
                                                />
                                            </div>
                                        </Show>
                                    </div>
                                </Show>
                            </div>
                        </SidebarLayout>
                    </TableListContext.Provider>
                )}
            </Show>
        </Show>
    );
}

function SplitPaneToolbar(props: {
    doc: AnyLiveDoc;
    docRef: DocRef;
    secondaryDoc: AnyLiveDoc | undefined;
    secondaryDocRef: DocRef | undefined;
    panelSizes: number[] | undefined;
    closeSidePanel: () => void;
    maximizeSidePanel: () => void;
    togglePrimaryHistorySidebar: () => void;
    toggleSecondaryHistorySidebar: () => void;
    llmConversationsAvailable: boolean;
    llmConversationsOpen: boolean;
    primaryPaneFocus: FocusHandle;
    secondaryPaneFocus: FocusHandle;
}) {
    const secondaryPanelSize = () => props.panelSizes?.[1];
    const primaryPanelSize = () => props.panelSizes?.[0];

    return (
        <div
            class="split-pane-toolbar"
            classList={{
                "llm-conversations-available": props.llmConversationsAvailable,
                "llm-conversations-open": props.llmConversationsOpen,
            }}
        >
            <DocumentBreadcrumbs liveDoc={props.doc.liveDoc} docRefId={props.docRef.refId} />
            <span class="filler" />
            <Show when={!secondaryPanelSize()}>
                <div class="single-pane-toolbar">
                    <PaneToolbarButtons
                        doc={props.doc}
                        docRef={props.docRef}
                        toggleHistorySidebar={props.togglePrimaryHistorySidebar}
                        paneFocus={props.primaryPaneFocus}
                    />
                </div>
            </Show>
            <Show when={secondaryPanelSize()}>
                <div
                    class="primary-permissions-toolbar toolbar"
                    style={{
                        left: `calc((100% - var(--llm-conversation-pane-offset)) * ${primaryPanelSize() ?? 0})`,
                    }}
                >
                    <PaneToolbarButtons
                        doc={props.doc}
                        docRef={props.docRef}
                        toggleHistorySidebar={props.togglePrimaryHistorySidebar}
                        paneFocus={props.primaryPaneFocus}
                    />
                </div>
            </Show>
            <Show when={secondaryPanelSize()}>
                {(panelSize) => (
                    <SecondaryToolbar
                        panelSize={panelSize()}
                        secondaryDoc={props.secondaryDoc}
                        secondaryDocRef={props.secondaryDocRef}
                        closeSidePanel={props.closeSidePanel}
                        maximizeSidePanel={props.maximizeSidePanel}
                        toggleHistorySidebar={props.toggleSecondaryHistorySidebar}
                        secondaryPaneFocus={props.secondaryPaneFocus}
                    />
                )}
            </Show>
        </div>
    );
}

function useDuplicateDocument() {
    const api = useApi();
    const navigate = useNavigate();

    return async (liveDoc: AnyLiveDoc) => {
        const doc = serializeAutomergeDocument(
            Automerge.save<Document>(liveDoc.liveDoc.docHandle.doc()),
        ) as Document;
        const newRef = await api.duplicateDoc(doc);
        navigate(`/${doc.type}/${newRef}`);
    };
}

/** Toolbar buttons for a single document pane: side pane toggles and permissions. */
function PaneToolbarButtons(props: {
    doc: AnyLiveDoc;
    docRef: DocRef;
    toggleHistorySidebar: () => void;
    paneFocus: FocusHandle;
}) {
    const duplicateDocument = useDuplicateDocument();
    return (
        <>
            <IconButton
                onClick={() => {
                    props.paneFocus.setFocused(true);
                    props.toggleHistorySidebar();
                }}
                tooltip="Toggle history"
            >
                <History size={20} />
            </IconButton>
            <PermissionsButton
                docName={props.doc.liveDoc.doc.name}
                documentType={props.doc.liveDoc.doc.type}
                docRef={props.docRef}
                onDuplicate={() => duplicateDocument(props.doc)}
            />
        </>
    );
}

function SecondaryToolbar(props: {
    panelSize: number;
    secondaryDoc: AnyLiveDoc | undefined;
    secondaryDocRef: DocRef | undefined;
    closeSidePanel: () => void;
    maximizeSidePanel: () => void;
    toggleHistorySidebar: () => void;
    secondaryPaneFocus: FocusHandle;
}) {
    return (
        <>
            <div
                class="secondary-toolbar toolbar"
                style={{
                    left: `calc((100% - var(--llm-conversation-pane-offset)) * ${1 - props.panelSize})`,
                }}
            >
                <IconButton onClick={props.closeSidePanel} tooltip="Close">
                    <ChevronsRight />
                </IconButton>
                <IconButton onClick={props.maximizeSidePanel} tooltip="Open in full page">
                    <Maximize2 />
                </IconButton>
            </div>
            <Show
                when={
                    props.secondaryDoc &&
                    props.secondaryDocRef && {
                        doc: props.secondaryDoc,
                        docRef: props.secondaryDocRef,
                    }
                }
            >
                {(secondary) => (
                    <div class="secondary-permissions-toolbar toolbar">
                        <PaneToolbarButtons
                            doc={secondary().doc}
                            docRef={secondary().docRef}
                            toggleHistorySidebar={props.toggleHistorySidebar}
                            paneFocus={props.secondaryPaneFocus}
                        />
                    </div>
                )}
            </Show>
        </>
    );
}

function ResizablePanels(props: {
    primaryDoc: AnyLiveDoc;
    primaryDocRef: DocRef;
    secondaryDoc: AnyLiveDocWithRef | undefined;
    isSidePanelOpen: boolean;
    closeSidePanel: () => void;
    refetchPrimaryDoc: () => void;
    refetchSecondaryDoc: () => void;
    setResizableContext: (context: ContextValue) => void;
    primaryHistoryOpen: boolean;
    secondaryHistoryOpen: boolean;
    primaryPaneFocus: FocusHandle;
    secondaryPaneFocus: FocusHandle;
}) {
    return (
        <Resizable class="resizeable-panels">
            {() => {
                const context = Resizable.useContext();
                props.setResizableContext(context);

                return (
                    <>
                        <Resizable.Panel class="content-panel" initialSize={1} minSize={0.25}>
                            <DocumentPane
                                doc={props.primaryDoc}
                                docRef={props.primaryDocRef}
                                refetchPrimaryDoc={props.refetchPrimaryDoc}
                                refetchSecondaryDoc={props.refetchSecondaryDoc}
                                historySidebarOpen={props.primaryHistoryOpen}
                                focus={props.primaryPaneFocus}
                            />
                        </Resizable.Panel>
                        <Show when={props.isSidePanelOpen}>
                            <ResizableHandle class="resizeable-handle" />
                            <Resizable.Panel
                                class="content-panel"
                                initialSize={INITIAL_SPLIT_SIZE}
                                minSize={0.25}
                                onCollapse={props.closeSidePanel}
                            >
                                <Show when={props.secondaryDoc}>
                                    {(secondaryLiveDocWithRef) => (
                                        <DocumentPane
                                            doc={secondaryLiveDocWithRef().liveDoc}
                                            docRef={secondaryLiveDocWithRef().docRef}
                                            refetchPrimaryDoc={props.refetchPrimaryDoc}
                                            refetchSecondaryDoc={props.refetchSecondaryDoc}
                                            historySidebarOpen={props.secondaryHistoryOpen}
                                            focus={props.secondaryPaneFocus}
                                        />
                                    )}
                                </Show>
                            </Resizable.Panel>
                        </Show>
                    </>
                );
            }}
        </Resizable>
    );
}

export function DocumentPane(props: {
    doc: AnyLiveDoc;
    docRef: DocRef;
    refetchPrimaryDoc: () => void;
    refetchSecondaryDoc: () => void;
    historySidebarOpen: boolean;
    focus: FocusHandle;
}) {
    const api = useApi();
    const duplicateDocument = useDuplicateDocument();
    const [isDeleted, setIsDeleted] = createSignal(false);
    const isReadOnly = () => {
        const { anyone, user } = props.docRef.permissions;
        return ![anyone, user].some((level) => level === "Write" || level === "Own");
    };

    createEffect(() => {
        setIsDeleted(props.docRef.isDeleted);
    });

    const handleRestore = async () => {
        const refId = props.docRef.refId;

        if (!refId) {
            return;
        }

        // optimistic restore
        setIsDeleted(false);

        try {
            const result = await api.rpc.restore_ref.mutate(refId);
            if (result.tag === "Ok") {
                api.clearCachedDoc(refId);
                props.refetchPrimaryDoc();
                props.refetchSecondaryDoc();
            } else {
                console.error(`Failed to restore document: ${result.message}`);
            }
        } catch (error) {
            console.error(`Error restoring document: ${error}`);
        }
    };

    const canRestore = () => props.docRef.permissions.user === "Own";

    const history = useSnapshotHistory(() => props.docRef.refId);

    makeEventListener(window, "keydown", (evt) => {
        if (!props.focus.hasFocus()) {
            return;
        }
        const key = evt.key.toUpperCase();
        const hasPrimary = keyEventHasModifier(evt, primaryModifier);
        if (!hasPrimary || evt.altKey) {
            return;
        }

        if (key === "Z" && !evt.shiftKey && history.canUndo()) {
            history.onUndo();
            return evt.preventDefault();
        }
        if (
            ((key === "Z" && evt.shiftKey) || (key === "Y" && !evt.shiftKey)) &&
            history.canRedo()
        ) {
            history.onRedo();
            return evt.preventDefault();
        }
    });

    // oxlint-disable solid/reactivity -- Context.Provider value getter is reactive
    return (
        <DocRefIdContext.Provider value={() => props.docRef.refId}>
            <div class="document-pane-layout">
                <div class="document-pane-content" onMouseDown={() => props.focus.setFocused(true)}>
                    <Show when={isDeleted()}>
                        <WarningBanner
                            actions={
                                <Show when={canRestore()}>
                                    <Button
                                        variant="utility"
                                        onClick={(e) => {
                                            e.preventDefault();
                                            void handleRestore();
                                        }}
                                    >
                                        <RotateCcw size={16} /> Restore it
                                    </Button>
                                </Show>
                            }
                        >
                            This {documentTypeLabel(props.doc.type)} has been deleted and will not
                            be listed in your documents.
                        </WarningBanner>
                    </Show>
                    <Show when={!isDeleted() && isReadOnly()}>
                        <WarningBanner
                            actions={
                                <Button
                                    variant="utility"
                                    onClick={() => {
                                        void duplicateDocument(props.doc).catch((error) =>
                                            console.error("Failed to duplicate document:", error),
                                        );
                                    }}
                                >
                                    <CopyIcon size={16} /> Duplicate
                                </Button>
                            }
                        >
                            This {documentTypeLabel(props.doc.type)} is read-only. Duplicate it to
                            make an editable copy.
                        </WarningBanner>
                    </Show>
                    <Switch>
                        <Match keyed when={props.doc.type === "model" && props.doc}>
                            {(liveModel) => <ModelDocumentHead liveModel={liveModel} />}
                        </Match>
                        <Match keyed when={props.doc.type === "diagram" && props.doc}>
                            {(liveDiagram) => (
                                <DocumentHead liveDoc={liveDiagram.liveDoc}>
                                    <DiagramInfo liveDiagram={liveDiagram} />
                                </DocumentHead>
                            )}
                        </Match>
                        <Match keyed when={props.doc.type === "analysis" && props.doc}>
                            {(liveAnalysis) => (
                                <DocumentHead liveDoc={liveAnalysis.liveDoc}>
                                    <AnalysisInfo liveAnalysis={liveAnalysis} />
                                </DocumentHead>
                            )}
                        </Match>
                        <Match keyed when={props.doc.type === "instance" && props.doc}>
                            {(liveInstance) => (
                                <DocumentHead liveDoc={liveInstance.liveDoc}>
                                    <InstanceInfo liveInstance={liveInstance} />
                                </DocumentHead>
                            )}
                        </Match>
                        <Match keyed when={props.doc.type === "llmconversation" && props.doc}>
                            {(liveConversation) => (
                                <DocumentHead liveDoc={liveConversation.liveDoc}>
                                    <LLMConversationInfo liveConversation={liveConversation} />
                                </DocumentHead>
                            )}
                        </Match>
                    </Switch>
                    <Switch>
                        <Match keyed when={props.doc.type === "model" && props.doc}>
                            {(liveModel) => (
                                <div class="notebook-container">
                                    <ModelNotebookEditor
                                        liveModel={liveModel}
                                        focus={props.focus}
                                    />
                                </div>
                            )}
                        </Match>
                        <Match keyed when={props.doc.type === "diagram" && props.doc}>
                            {(liveDiagram) => (
                                <div class="notebook-container">
                                    <DiagramNotebookEditor
                                        liveDiagram={liveDiagram}
                                        focus={props.focus}
                                    />
                                </div>
                            )}
                        </Match>
                        <Match keyed when={props.doc.type === "analysis" && props.doc}>
                            {(liveAnalysis) => (
                                <div class="notebook-container">
                                    <AnalysisNotebookEditor
                                        liveAnalysis={liveAnalysis}
                                        focus={props.focus}
                                    />
                                </div>
                            )}
                        </Match>
                        <Match keyed when={props.doc.type === "instance" && props.doc}>
                            {(liveInstance) => (
                                <InstanceEditor
                                    instance={liveInstance.instance}
                                    refId={props.docRef.refId}
                                    focus={props.focus}
                                />
                            )}
                        </Match>
                        <Match keyed when={props.doc.type === "llmconversation" && props.doc}>
                            {(liveConversation) => (
                                <LLMConversationEditor
                                    conversation={liveConversation.conversation}
                                    docRef={props.docRef}
                                />
                            )}
                        </Match>
                    </Switch>
                </div>
                <Show when={props.historySidebarOpen && props.docRef.refId}>
                    <div class="history-sidebar">
                        <HistorySidebar history={history} />
                    </div>
                </Show>
            </div>
        </DocRefIdContext.Provider>
    );
}

async function getLiveDocument(
    refId: string,
    api: Api,
    models: ModelLibrary<string>,
    binder: ApiBinder,
    documentType: DocumentType,
): Promise<AnyLiveDocWithRef> {
    switch (documentType) {
        case "model": {
            const docRef = await api.getDocRef(refId);
            const liveDoc = await models.getLiveModel(refId);
            return { liveDoc, docRef };
        }
        case "diagram": {
            const { liveDiagram, docRef } = await getLiveDiagram(refId, api, models);
            return { liveDoc: liveDiagram, docRef };
        }
        case "analysis": {
            const { liveAnalysis, docRef } = await getLiveAnalysis(refId, api, models);
            return { liveDoc: liveAnalysis, docRef };
        }
        case "instance": {
            const { liveInstance, docRef } = await getLiveInstance(refId, api, models, binder);
            return { liveDoc: liveInstance, docRef };
        }
        case "llmconversation": {
            const { liveConversation, docRef } = await getLiveLLMConversation(
                refId,
                api,
                models,
                binder,
            );
            return { liveDoc: liveConversation, docRef };
        }
        default:
            assertExhaustive(documentType);
    }
}
