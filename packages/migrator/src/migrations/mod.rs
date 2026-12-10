use sqlx::Postgres;
use sqlx_migrator::migration::Migration;
use sqlx_migrator::vec_box;

mod m20241004010448_document_refs;
mod m20241025030906_users;
mod m20250409171833_add_permissions_object_subject_idx;
mod m20250516154702_automerge_storage;
mod m20250805230408_fix_automerge_storage;
mod m20250924133640_add_refs_deleted_at;
mod m20251006141026_get_ref_stubs;
mod m20260124120000_add_user_fk_cascade;
mod m20260320000000_add_user_state_doc_id;
mod m20260414000000_snapshot_history;
mod m20260714000000_add_inference_keys;
mod m20260804000000_add_settings_llm_enabled;
mod m20261209000000_analysis_plugin_ids;

pub fn migrations() -> Vec<Box<dyn Migration<Postgres>>> {
    vec_box![
        m20241004010448_document_refs::DocumentRefs,
        m20241025030906_users::Users,
        m20250409171833_add_permissions_object_subject_idx::AddPermissionsObjectSubjectIdx,
        m20250516154702_automerge_storage::AutomergeStorage,
        m20250805230408_fix_automerge_storage::FixAutomergeStorage,
        m20251006141026_get_ref_stubs::GetRefStubs,
        m20250924133640_add_refs_deleted_at::AddRefsDeletedAt,
        m20260124120000_add_user_fk_cascade::AddUserFkCascade,
        m20260320000000_add_user_state_doc_id::AddUserStateDocId,
        m20260414000000_snapshot_history::SnapshotHistory,
        m20260714000000_add_inference_keys::AddInferenceKeys,
        m20260804000000_add_settings_llm_enabled::AddSettingsLlmEnabled,
        m20261209000000_analysis_plugin_ids::AnalysisPluginIds,
    ]
}
