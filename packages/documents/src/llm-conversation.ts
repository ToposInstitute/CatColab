import {
    LLMConversation as LLMConversationMethods,
    type LLMConversationDocument,
} from "catcolab-document-methods";
import type { FeedbackResolution, LLMInteraction, Uuid } from "catcolab-document-types";
import { configureDocumentWithAccess } from "./access";
import type { DocumentRef, DocumentStore } from "./document-store";
import { registerDocument } from "./document/handle_registry";
import type { Shape } from "./shape";
import type { SupportedDocument } from "./supported-document";
import type { DeepReadonly } from "./util/deep-readonly";
import { createSubscriptionScope } from "./util/subscription-scope";

export type { LLMConversationDocument } from "catcolab-document-methods";

export interface LLMConversationReader<A> {
    readonly ref: Readonly<DocumentRef>;
    readonly attachment: A;
    data(): DeepReadonly<LLMConversationDocument>;
    readonly title: string;

    interactions(): DeepReadonly<LLMInteraction[]>;
    dump(): LLMConversationDocument;
    onChange(callback: () => void): () => void;
    dispose(): void;
}

export interface LLMConversationWriter {
    appendInteraction(interaction: LLMInteraction): void;
    appendInteractions(interactions: readonly LLMInteraction[]): void;
    rejectPendingFeedbackRequests(): void;
    resolveFeedbackRequest(
        requestId: Uuid,
        resolution: Exclude<FeedbackResolution, "unresolved">,
    ): boolean;

    update(patch: Partial<{ title: string }>): void;
}

export type LLMConversation<A> =
    | (LLMConversationReader<A> & { readonly access: "readonly" })
    | (LLMConversationReader<A> & LLMConversationWriter & { readonly access: "writable" });

export function llmConversationFromStore<
    Handle,
    Attachment extends SupportedDocument<Shape, Handle, Version>,
    Version,
>(
    store: DocumentStore<Handle, Version>,
    handle: Handle,
    attachment: Attachment,
): LLMConversation<Attachment> {
    const scope = createSubscriptionScope();

    function data(): DeepReadonly<LLMConversationDocument> {
        return store.getDocumentSnapshot(handle) as DeepReadonly<LLMConversationDocument>;
    }

    function appendInteractions(interactions: readonly LLMInteraction[]): void {
        if (interactions.length === 0) {
            return;
        }
        store.changeDocument(handle, (document) => {
            for (const interaction of interactions) {
                LLMConversationMethods.appendLLMInteraction(
                    document as LLMConversationDocument,
                    interaction,
                );
            }
        });
    }

    const reader: LLMConversationReader<Attachment> = {
        ref: Object.freeze({ ...store.getDocumentRef(handle) }),
        attachment,
        data,
        get title(): string {
            return data().name;
        },
        interactions(): DeepReadonly<LLMInteraction[]> {
            return data().interactions;
        },
        dump(): LLMConversationDocument {
            return structuredClone(store.getDocumentSnapshot(handle)) as LLMConversationDocument;
        },
        dispose: scope.dispose,
        onChange(callback: () => void): () => void {
            return scope.track(store.subscribe(handle, callback));
        },
    };
    const writer: LLMConversationWriter = {
        appendInteraction(interaction: LLMInteraction): void {
            appendInteractions([interaction]);
        },
        appendInteractions,
        rejectPendingFeedbackRequests(): void {
            store.changeDocument(handle, (document) => {
                LLMConversationMethods.rejectPendingFeedbackRequests(
                    document as LLMConversationDocument,
                );
            });
        },
        resolveFeedbackRequest(
            requestId: Uuid,
            resolution: Exclude<FeedbackResolution, "unresolved">,
        ): boolean {
            let resolved = false;
            store.changeDocument(handle, (document) => {
                resolved = LLMConversationMethods.resolveUserFeedbackRequest(
                    document as LLMConversationDocument,
                    requestId,
                    resolution,
                );
            });
            return resolved;
        },
        update(patch: Partial<{ title: string }>): void {
            if (patch.title !== undefined) {
                store.changeDocument(handle, (document) => {
                    (document as LLMConversationDocument).name = patch.title as string;
                });
            }
        },
    };
    return registerDocument(
        store,
        handle,
        configureDocumentWithAccess(reader, writer, store.getDocumentAccess(handle)),
    );
}
