use anyhow::{Context, Result, anyhow, bail, ensure};
use automerge::transaction::Transactable;
use automerge::{Automerge, ObjId, ObjType, Prop, ROOT, ReadDoc, Value};
use catcolab_document_types::automerge_json::hydrate_to_json_with_rich_text;
use samod::{DocHandle, Repo};
use sqlx::{PgConnection, PgPool, Postgres};
use sqlx_migrator::{Migration, Operation, error::Error, vec_box};
use uuid::Uuid;

use super::m20260414000000_snapshot_history::{SnapshotHistory, pool_for_current_database};
use crate::storage::PostgresStorage;

mod analysis_ids;

use analysis_ids::{legacy_analysis_id, plugin_analysis_id};

#[derive(Debug, PartialEq, Eq)]
enum AnalysisType {
    Model,
    Diagram,
}

pub(crate) struct AnalysisPluginIds;

#[async_trait::async_trait]
impl Migration<Postgres> for AnalysisPluginIds {
    fn app(&self) -> &str {
        "backend"
    }

    fn name(&self) -> &str {
        "20261209000000_analysis_plugin_ids"
    }

    fn parents(&self) -> Vec<Box<dyn Migration<Postgres>>> {
        vec_box![SnapshotHistory]
    }

    fn operations(&self) -> Vec<Box<dyn Operation<Postgres>>> {
        vec_box![MigrateAnalysisPluginIds]
    }

    fn is_atomic(&self) -> bool {
        false
    }
}

struct MigrateAnalysisPluginIds;

#[async_trait::async_trait]
impl Operation<Postgres> for MigrateAnalysisPluginIds {
    async fn up(&self, conn: &mut PgConnection) -> Result<(), Error> {
        run(conn, Direction::Up).await
    }

    async fn down(&self, conn: &mut PgConnection) -> Result<(), Error> {
        run(conn, Direction::Down).await
    }

    fn is_destructible(&self) -> bool {
        true
    }
}

#[derive(Clone, Copy, Debug)]
enum Direction {
    Up,
    Down,
}

impl Direction {
    fn is_candidate(self, id: &str) -> bool {
        match self {
            Self::Up => !id.contains('/'),
            Self::Down => id.starts_with("std/"),
        }
    }

    fn replacement(self, kind: &AnalysisType, theory: &str, id: &str) -> Option<&'static str> {
        match self {
            Self::Up => plugin_analysis_id(kind, theory, id),
            Self::Down => legacy_analysis_id(kind, theory, id),
        }
    }
}

async fn run(conn: &mut PgConnection, direction: Direction) -> Result<(), Error> {
    let pool = pool_for_current_database(conn).await?;
    backfill(&pool, direction)
        .await
        .map_err(|err| Error::from(err.into_boxed_dyn_error()))
}

async fn backfill(pool: &PgPool, direction: Direction) -> Result<()> {
    let doc_ids: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT refs.doc_id FROM refs
         JOIN snapshots ON snapshots.id = refs.current_snapshot
         WHERE snapshots.content->>'type' = 'analysis' ORDER BY refs.doc_id",
    )
    .fetch_all(pool)
    .await?;

    let stats = scan(pool, &doc_ids, direction, true).await?;
    let verified = scan(pool, &doc_ids, direction, false).await?;
    ensure!(
        verified.mapped == 0,
        "{} cells still need migration after reloading storage",
        verified.mapped
    );
    // Replace analysis snapshot history with the converted state so restoring an old
    // snapshot cannot bring back incompatible IDs. Rolling back does not recover that history.
    reset_snapshot_history(pool, &verified.baselines).await?;
    tracing::info!(
        ?direction,
        documents = doc_ids.len(),
        updated = stats.mapped,
        skipped = stats.unmapped,
        "Migrated analysis plugin IDs"
    );
    Ok(())
}

struct Baseline {
    doc_id: String,
    heads: Vec<Vec<u8>>,
    content: serde_json::Value,
}

impl Baseline {
    fn capture(doc_id: &str, doc: &Automerge) -> Result<Self> {
        Ok(Self {
            doc_id: doc_id.to_owned(),
            heads: doc.get_heads().iter().map(|head| head.0.to_vec()).collect(),
            content: hydrate_to_json_with_rich_text(doc)?,
        })
    }
}

async fn reset_snapshot_history(pool: &PgPool, baselines: &[Baseline]) -> Result<()> {
    let mut tx = pool.begin().await?;
    let mut reset_refs = Vec::<Uuid>::new();
    for baseline in baselines {
        let refs: Vec<Uuid> = sqlx::query_scalar(
            "WITH baseline AS (
                INSERT INTO snapshots(for_ref, content, created_at, heads)
                SELECT r.id, $2, NOW(), $3
                FROM refs r JOIN snapshots s ON s.id = r.current_snapshot
                WHERE r.doc_id = $1 AND s.content->>'type' = 'analysis'
                  AND (s.heads <> $3 OR s.content <> $2 OR s.parent IS NOT NULL
                    OR EXISTS (SELECT 1 FROM snapshots h WHERE h.for_ref = r.id AND h.id <> s.id))
                RETURNING id, for_ref
            )
            UPDATE refs r
            SET current_snapshot = baseline.id
            FROM baseline WHERE r.id = baseline.for_ref
            RETURNING r.id",
        )
        .bind(&baseline.doc_id)
        .bind(&baseline.content)
        .bind(&baseline.heads)
        .fetch_all(&mut *tx)
        .await?;
        reset_refs.extend(refs);
    }
    sqlx::query(
        "DELETE FROM snapshots s USING refs r
         WHERE r.id = ANY($1) AND s.for_ref = r.id AND s.id <> r.current_snapshot",
    )
    .bind(&reset_refs)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    tracing::info!(refs = reset_refs.len(), "Reset analysis snapshot history");
    Ok(())
}

#[derive(Default)]
struct Stats {
    mapped: usize,
    unmapped: usize,
    baselines: Vec<Baseline>,
}

async fn scan(
    pool: &PgPool,
    doc_ids: &[String],
    direction: Direction,
    apply: bool,
) -> Result<Stats> {
    let storage = if apply {
        PostgresStorage::upsert_only(pool.clone())
    } else {
        PostgresStorage::read_only(pool.clone())
    };
    let repo = Repo::build_tokio().with_storage(storage.clone()).load().await;
    let mut stats = Stats::default();
    let mut errors = 0;
    for id in doc_ids {
        let result = async {
            let handle = find(&repo, id).await?;
            let result = migrate_document(pool, &repo, &handle, id, direction, apply).await?;
            if !apply {
                stats.baselines.push(handle.with_document(|doc| Baseline::capture(id, doc))?);
            }
            Ok::<_, anyhow::Error>(result)
        }
        .await;
        match result {
            Ok(result) => {
                stats.mapped += result.mapped;
                stats.unmapped += result.unmapped;
            }
            Err(err) => {
                tracing::error!(doc_id = id, error = %format_args!("{err:#}"), "Could not migrate analysis document");
                errors += 1;
            }
        }
    }
    repo.stop().await;
    ensure!(
        !storage.write_failed(),
        "Automerge storage writes failed; fix the reported errors and rerun"
    );
    ensure!(
        errors == 0,
        "{errors} documents could not be processed; fix the reported errors and rerun"
    );
    Ok(stats)
}

async fn find(repo: &Repo, id: &str) -> Result<DocHandle> {
    repo.find(id.parse().context("invalid Automerge document ID")?)
        .await?
        .with_context(|| format!("missing Automerge document {id}"))
}

async fn find_ref(pool: &PgPool, repo: &Repo, id: Uuid) -> Result<DocHandle> {
    let doc_id: String = sqlx::query_scalar("SELECT doc_id FROM refs WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await?
        .with_context(|| format!("missing linked ref {id}"))?;
    find(repo, &doc_id).await
}

async fn migrate_document(
    pool: &PgPool,
    repo: &Repo,
    handle: &DocHandle,
    id: &str,
    direction: Direction,
    apply: bool,
) -> Result<Stats> {
    let Some((kind, parent)) = handle.with_document(|doc| -> Result<_> {
        ensure!(string(doc, &ROOT, "type")? == "analysis", "expected an analysis document");
        if !analysis_cells(doc)?.iter().any(|cell| direction.is_candidate(&cell.id)) {
            return Ok(None);
        }
        let kind = match string(doc, &ROOT, "analysisType")?.as_str() {
            "model" => AnalysisType::Model,
            "diagram" => AnalysisType::Diagram,
            other => bail!("unknown analysis type {other:?}"),
        };
        Ok(Some((kind, link(doc, "analysisOf")?)))
    })?
    else {
        return Ok(Stats::default());
    };
    let parent = find_ref(pool, repo, parent).await?;
    let model = match kind {
        AnalysisType::Model => parent,
        AnalysisType::Diagram => {
            let model_ref = parent.with_document(|doc| -> Result<_> {
                ensure!(string(doc, &ROOT, "type")? == "diagram", "expected a linked diagram");
                link(doc, "diagramIn")
            })?;
            find_ref(pool, repo, model_ref).await?
        }
    };
    let theory = model.with_document(|doc| -> Result<_> {
        ensure!(string(doc, &ROOT, "type")? == "model", "expected a linked model");
        string(doc, &ROOT, "theory")
    })?;
    handle.with_document(|doc| {
        migrate_cells(doc, &kind, &theory, direction, apply, |old, new| {
            if apply && new.is_none() {
                tracing::warn!(doc_id = id, analysis_kind = ?kind, theory, analysis_id = old, "Skipping unmapped analysis ID");
            }
        })
    })
}

fn link(doc: &Automerge, key: &str) -> Result<Uuid> {
    let link = object(doc, &ROOT, key, ObjType::Map)?;
    string(doc, &link, "_id")?
        .parse()
        .with_context(|| format!("invalid {key} ref ID"))
}

fn object(doc: &Automerge, parent: &ObjId, key: impl Into<Prop>, kind: ObjType) -> Result<ObjId> {
    let key = key.into();
    match doc.get(parent, key.clone())? {
        Some((Value::Object(actual), id)) if actual == kind => Ok(id),
        _ => bail!("expected {kind:?} at {key:?}"),
    }
}

fn string(doc: &Automerge, parent: &ObjId, key: &str) -> Result<String> {
    match doc.get(parent, key)? {
        Some((Value::Object(ObjType::Text), id)) => Ok(doc.text(id)?),
        Some((Value::Scalar(value), _)) => value
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| anyhow!("expected a string at {key}")),
        _ => bail!("expected a string at {key}"),
    }
}

struct Cell {
    id: String,
    content: ObjId,
}

fn analysis_cells(doc: &Automerge) -> Result<Vec<Cell>> {
    let notebook = object(doc, &ROOT, "notebook", ObjType::Map)?;
    let cells = match doc.get(&notebook, "cellContents")? {
        Some((Value::Object(ObjType::Map), contents)) => doc
            .keys(&contents)
            .map(|key| object(doc, &contents, key, ObjType::Map))
            .collect::<Result<Vec<_>>>()?,
        None => {
            let contents = object(doc, &notebook, "cells", ObjType::List)?;
            (0..doc.length(&contents))
                .map(|i| object(doc, &contents, i, ObjType::Map))
                .collect::<Result<Vec<_>>>()?
        }
        _ => bail!("expected a map at cellContents"),
    };
    let mut formal = Vec::new();
    for cell in cells {
        if string(doc, &cell, "tag")? == "formal" {
            let content = object(doc, &cell, "content", ObjType::Map)?;
            formal.push(Cell {
                id: string(doc, &content, "id")?,
                content,
            });
        }
    }
    Ok(formal)
}

fn migrate_cells(
    doc: &mut Automerge,
    kind: &AnalysisType,
    theory: &str,
    direction: Direction,
    apply: bool,
    mut report: impl FnMut(&str, Option<&str>),
) -> Result<Stats> {
    let mut stats = Stats::default();
    let mut edits = Vec::new();
    for cell in analysis_cells(doc)? {
        if !direction.is_candidate(&cell.id) {
            continue;
        }
        let replacement = direction.replacement(kind, theory, &cell.id);
        report(&cell.id, replacement);
        if let Some(replacement) = replacement {
            let text = match doc.get(&cell.content, "id")? {
                Some((Value::Object(ObjType::Text), id)) => Some(id),
                _ => None,
            };
            edits.push((cell.content, text, replacement));
        } else {
            stats.unmapped += 1;
        }
    }
    stats.mapped = edits.len();
    if apply && !edits.is_empty() {
        doc.transact::<_, _, automerge::AutomergeError>(|tx| {
            for (content, text, replacement) in edits {
                if let Some(text) = text {
                    tx.update_text(&text, replacement)?;
                } else {
                    tx.put(&content, "id", replacement)?;
                }
            }
            Ok(())
        })
        .map_err(|err| err.error)?;
    }
    Ok(stats)
}

#[cfg(test)]
mod tests {
    use super::*;
    use catcolab_document_types::automerge_json::automerge_doc_from_json;
    use catcolab_document_types::automerge_util::copy_doc_at_heads;
    use serde_json::json;

    #[test]
    fn round_trip_preserves_settings_and_history() -> Result<()> {
        let formal = json!({"tag": "formal", "content": {"id": "graph", "content": {"direction": "Horizontal"}}});
        let unknown =
            json!({"tag": "formal", "content": {"id": "custom", "content": {"value": 42}}});
        for (notebook, id_pointer) in [
            (json!({"cells": [formal, unknown]}), "/notebook/cells/0/content/id"),
            (
                json!({"cellContents": {"one": formal, "two": unknown}, "cellOrder": ["two", "one"]}),
                "/notebook/cellContents/one/content/id",
            ),
        ] {
            let original = json!({"notebook": notebook});
            let mut doc = automerge_doc_from_json(&original)?;
            let heads = doc.get_heads();
            let run = |doc: &mut Automerge, direction, apply| {
                migrate_cells(doc, &AnalysisType::Diagram, "unary-dec", direction, apply, |_, _| {})
            };
            let stats = run(&mut doc, Direction::Up, false)?;
            assert_eq!((stats.mapped, stats.unmapped), (1, 1));
            assert_eq!(doc.get_heads(), heads);
            run(&mut doc, Direction::Up, true)?;
            let mut expected = original.clone();
            *expected.pointer_mut(id_pointer).unwrap() = json!("std/graph-visualization/diagram");
            let up_baseline = Baseline::capture("analysis", &doc)?;
            assert_eq!(up_baseline.content, expected);
            assert_eq!(hydrate_to_json_with_rich_text(&doc.fork_at(&heads)?)?, original);
            let migrated_heads = doc.get_heads();
            assert_eq!(run(&mut doc, Direction::Up, true)?.mapped, 0);
            assert_eq!(doc.get_heads(), migrated_heads);
            assert_eq!(run(&mut doc, Direction::Down, true)?.mapped, 1);
            assert_eq!(hydrate_to_json_with_rich_text(&doc)?, original);
            let down_baseline = Baseline::capture("analysis", &doc)?;
            assert_eq!(down_baseline.content, original);
            let restored_heads = doc.get_heads();
            assert_eq!(run(&mut doc, Direction::Down, true)?.mapped, 0);
            assert_eq!(doc.get_heads(), restored_heads);
            assert_eq!(run(&mut doc, Direction::Up, true)?.mapped, 1);
            assert_eq!(hydrate_to_json_with_rich_text(&doc)?, expected);
            for baseline in [down_baseline, up_baseline] {
                let heads: Vec<_> = baseline
                    .heads
                    .iter()
                    .map(|head| automerge::ChangeHash(head.as_slice().try_into().unwrap()))
                    .collect();
                doc.transact(|tx| copy_doc_at_heads(tx, &heads)).map_err(|err| err.error)?;
                assert_eq!(hydrate_to_json_with_rich_text(&doc)?, baseline.content);
            }
        }
        Ok(())
    }
}
