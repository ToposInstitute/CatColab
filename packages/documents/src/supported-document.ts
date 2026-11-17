import type { Instance } from "./instance/document";
import type { LLMConversationReader, LLMConversationWriter } from "./llm-conversation";
import type { ModelDocument } from "./model/document";
import type { Notebook } from "./model/document";
import type { Shape } from "./shape";

interface SupportedConversationReader<S extends Shape, H, V> extends LLMConversationReader<
    SupportedDocument<S, H, V>
> {}

/** Document owners that can be bound and staged in a transaction. */
export type SupportedDocument<S extends Shape = Shape, H = unknown, V = unknown> =
    | Notebook<S, ModelDocument, H, V>
    | Instance<S, H, V>
    | (SupportedConversationReader<S, H, V> & { readonly access: "readonly" })
    | (SupportedConversationReader<S, H, V> &
          LLMConversationWriter & { readonly access: "writable" });
