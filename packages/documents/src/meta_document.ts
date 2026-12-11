import type { UserState } from "catcolab-api/src/user_state";

import type { DeepReadonly } from "./util/deep-readonly";

export type { DocInfo, RelationInfo, UserInfo } from "catcolab-api/src/user_state";

export type MetaDocumentData = UserState;

export interface MetaDocument {
    data(): DeepReadonly<MetaDocumentData>;
    onChange(callback: () => void): () => void;
}
