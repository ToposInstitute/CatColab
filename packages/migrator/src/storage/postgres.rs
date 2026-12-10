use samod::storage::{Storage, StorageKey};
use sqlx::PgPool;
use std::collections::HashMap;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

/// A PostgreSQL-backed storage adapter for samod.
///
/// ## Database Schema
///
/// The adapter requires a table with the following structure:
/// ```sql
/// CREATE TABLE storage (
///     key text[] PRIMARY KEY,
///     data bytea NOT NULL
/// );
/// ```
#[derive(Clone)]
pub struct PostgresStorage {
    pool: PgPool,
    mode: Mode,
}

#[derive(Clone)]
enum Mode {
    ReadWrite,
    ReadOnly,
    UpsertOnly { write_failed: Arc<AtomicBool> },
}

impl PostgresStorage {
    /// Constructs a new PostgreSQL storage adapter.
    pub fn new(pool: PgPool) -> Self {
        Self { pool, mode: Mode::ReadWrite }
    }

    pub fn read_only(pool: PgPool) -> Self {
        Self { pool, mode: Mode::ReadOnly }
    }

    pub fn upsert_only(pool: PgPool) -> Self {
        Self {
            pool,
            mode: Mode::UpsertOnly {
                write_failed: Arc::new(AtomicBool::new(false)),
            },
        }
    }

    pub fn write_failed(&self) -> bool {
        match &self.mode {
            Mode::UpsertOnly { write_failed } => write_failed.load(Ordering::Relaxed),
            _ => false,
        }
    }
}

impl Storage for PostgresStorage {
    async fn load(&self, key: StorageKey) -> Option<Vec<u8>> {
        let key_parts: Vec<String> = key.into_iter().collect();

        let result = sqlx::query_scalar::<_, Vec<u8>>("SELECT data FROM storage WHERE key = $1")
            .bind(&key_parts)
            .fetch_optional(&self.pool)
            .await;

        match result {
            Ok(data) => data,
            Err(e) => {
                tracing::error!("Failed to load from storage: {}", e);
                None
            }
        }
    }

    async fn load_range(&self, prefix: StorageKey) -> HashMap<StorageKey, Vec<u8>> {
        let prefix_parts: Vec<String> = prefix.into_iter().collect();

        let result = if prefix_parts.is_empty() {
            sqlx::query_as::<_, (Vec<String>, Vec<u8>)>("SELECT key, data FROM storage")
                .fetch_all(&self.pool)
                .await
        } else {
            sqlx::query_as::<_, (Vec<String>, Vec<u8>)>(
                "SELECT key, data FROM storage WHERE key[1:cardinality($1::text[])] = $1::text[]",
            )
            .bind(&prefix_parts)
            .fetch_all(&self.pool)
            .await
        };

        match result {
            Ok(rows) => {
                let mut map = HashMap::new();
                for (key_parts, data) in rows {
                    if let Ok(storage_key) = StorageKey::from_parts(key_parts) {
                        map.insert(storage_key, data);
                    }
                }
                map
            }
            Err(e) => {
                tracing::error!("Failed to load range from storage: {}", e);
                HashMap::new()
            }
        }
    }

    async fn put(&self, key: StorageKey, data: Vec<u8>) {
        if matches!(self.mode, Mode::ReadOnly) {
            return;
        }
        let key_parts: Vec<String> = key.into_iter().collect();

        let result = sqlx::query(
            "
            INSERT INTO storage (key, data)
            VALUES ($1, $2)
            ON CONFLICT (key) DO UPDATE SET data = $2
            ",
        )
        .bind(&key_parts)
        .bind(&data)
        .execute(&self.pool)
        .await;

        if let Err(e) = result {
            if let Mode::UpsertOnly { write_failed } = &self.mode {
                write_failed.store(true, Ordering::Relaxed);
            }
            tracing::error!("Failed to put to storage: {}", e);
        }
    }

    async fn delete(&self, key: StorageKey) {
        if !matches!(self.mode, Mode::ReadWrite) {
            return;
        }
        let key_parts: Vec<String> = key.into_iter().collect();

        let result = sqlx::query("DELETE FROM storage WHERE key = $1")
            .bind(&key_parts)
            .execute(&self.pool)
            .await;

        if let Err(e) = result {
            tracing::error!("Failed to delete from storage: {}", e);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[sqlx::test(migrations = false)]
    async fn read_only_ignores_put_and_delete(
        pool: PgPool,
    ) -> Result<(), Box<dyn std::error::Error>> {
        sqlx::query("CREATE TABLE storage (key text[] PRIMARY KEY, data bytea NOT NULL)")
            .execute(&pool)
            .await?;

        let writer = PostgresStorage::new(pool.clone());
        let reader = PostgresStorage::read_only(pool);
        let existing = StorageKey::from_parts(["existing".to_owned()])?;
        let missing = StorageKey::from_parts(["missing".to_owned()])?;

        writer.put(existing.clone(), vec![1]).await;
        assert_eq!(reader.load(existing.clone()).await, Some(vec![1]));

        reader.put(missing.clone(), vec![2]).await;
        assert_eq!(reader.load(missing).await, None);

        reader.put(existing.clone(), vec![3]).await;
        assert_eq!(reader.load(existing.clone()).await, Some(vec![1]));

        reader.delete(existing.clone()).await;
        assert_eq!(reader.load(existing).await, Some(vec![1]));
        Ok(())
    }

    #[sqlx::test(migrations = false)]
    async fn upsert_only_preserves_old_chunks_after_failed_put(
        pool: PgPool,
    ) -> Result<(), Box<dyn std::error::Error>> {
        sqlx::query(
            "CREATE TABLE storage (key text[] PRIMARY KEY, data bytea NOT NULL CHECK (length(data) > 0))",
        )
        .execute(&pool)
        .await?;

        let storage = PostgresStorage::upsert_only(pool);
        let writer = storage.clone();
        let old = StorageKey::from_parts(["old".to_owned()])?;
        let replacement = StorageKey::from_parts(["replacement".to_owned()])?;

        writer.put(old.clone(), vec![1]).await;
        assert!(!storage.write_failed());

        writer.put(replacement.clone(), vec![]).await;
        writer.delete(old.clone()).await;

        assert!(storage.write_failed());
        assert_eq!(storage.load(old).await, Some(vec![1]));
        assert_eq!(storage.load(replacement).await, None);
        Ok(())
    }
}
