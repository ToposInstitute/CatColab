use std::env;
use std::fs;
use std::io::{self, BufRead, Write as _};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio, exit};
use std::thread;
use std::time::Duration;

use crate::env::read_env_var_from_file;
use crate::process_management::{
    ensure_success_or_exit, ensure_success_or_exit_with, output_or_exit, status_or_exit,
};

const STAGING_LOCAL_PGPORT: &str = "5434";
const PRODUCTION_LOCAL_PGPORT: &str = "5433";

pub(crate) enum DumpTarget {
    Local,
    Staging,
    Production,
}

impl DumpTarget {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Staging => "staging",
            Self::Production => "production",
        }
    }
}

struct TunnelGuard {
    child: Child,
}

impl Drop for TunnelGuard {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub(crate) struct PgConfig {
    pub(crate) host: String,
    pub(crate) port: String,
    pub(crate) user: String,
    pub(crate) password: String,
    pub(crate) dbname: String,
}

impl PgConfig {
    pub(crate) fn to_url(&self) -> String {
        format!(
            "postgres://{}:{}@{}:{}/{}",
            self.user, self.password, self.host, self.port, self.dbname
        )
    }
}

pub(crate) fn pg_config_from_env_file(path: &Path) -> PgConfig {
    let url = read_env_var_from_file(path, "DATABASE_URL").unwrap_or_else(|| {
        eprintln!("Error: DATABASE_URL is not set in {}.", path.display());
        exit(1);
    });

    parse_database_url(&url)
}

pub(crate) fn parse_database_url(url: &str) -> PgConfig {
    let rest = url
        .strip_prefix("postgres://")
        .or_else(|| url.strip_prefix("postgresql://"))
        .unwrap_or_else(|| {
            eprintln!("Error: DATABASE_URL must start with postgres:// or postgresql://");
            exit(1);
        });

    let (authority, dbname) = rest.split_once('/').unwrap_or_else(|| {
        eprintln!("Error: DATABASE_URL is missing the database name (expected /dbname).");
        exit(1);
    });

    let (userinfo, hostport) = authority.split_once('@').unwrap_or_else(|| {
        eprintln!("Error: DATABASE_URL is missing '@' separator.");
        exit(1);
    });

    let (user, password) = userinfo.split_once(':').unwrap_or((userinfo, ""));

    let (host, port) = if hostport.contains(':') {
        let (h, p) = hostport.split_once(':').unwrap();
        (h.to_string(), p.to_string())
    } else {
        (hostport.to_string(), "5432".to_string())
    };

    PgConfig {
        host,
        port,
        user: user.to_string(),
        password: password.to_string(),
        dbname: dbname.to_string(),
    }
}

pub(crate) fn default_pg_config(source: &Path) -> PgConfig {
    if source.exists()
        && let Some(url) = read_env_var_from_file(source, "DATABASE_URL")
    {
        return parse_database_url(&url);
    }
    PgConfig {
        host: "localhost".to_string(),
        port: "5432".to_string(),
        user: "catcolab".to_string(),
        password: "password".to_string(),
        dbname: "catcolab".to_string(),
    }
}

pub(crate) fn prompt_pg_config(defaults: &PgConfig) -> PgConfig {
    println!("[catcom] PostgreSQL is running but no .env files found.");
    println!("[catcom] Enter connection details (press Enter to accept defaults):");

    let user = prompt_field("  User", &defaults.user);
    let password = prompt_field("  Password", &defaults.password);
    let host = prompt_field("  Host", &defaults.host);
    let port = prompt_field("  Port", &defaults.port);
    let dbname = prompt_field("  Database", &defaults.dbname);

    PgConfig { host, port, user, password, dbname }
}

fn prompt_field(label: &str, default: &str) -> String {
    print!("{label} [{default}]: ");
    io::stdout().flush().unwrap();

    let mut line = String::new();
    io::stdin().lock().read_line(&mut line).unwrap_or_else(|e| {
        eprintln!("Error: failed to read from stdin: {e}");
        exit(1);
    });

    let value = line.trim();
    if value.is_empty() {
        default.to_string()
    } else {
        value.to_string()
    }
}

fn pgdata_dir() -> PathBuf {
    let data_dir = env::var("XDG_DATA_HOME").map(PathBuf::from).unwrap_or_else(|_| {
        let home = env::var("HOME").expect("HOME environment variable is not set");
        PathBuf::from(home).join(".local").join("share")
    });
    data_dir.join("catcolab").join("pgdata")
}

pub(crate) fn dump_db(repo_root: &Path, target: DumpTarget, to: Option<&str>) {
    let dumps_dir = repo_root.join("dumps");
    fs::create_dir_all(&dumps_dir).unwrap_or_else(|e| {
        eprintln!("Error: failed to create dumps directory {}: {e}", dumps_dir.display());
        exit(1);
    });

    let dump_file = match to {
        Some(path) => {
            let as_path = Path::new(path);
            if as_path.is_absolute() {
                as_path.to_path_buf()
            } else {
                dumps_dir.join(as_path)
            }
        }
        None => dumps_dir.join(format!("{}_dump_{}.sql", target.as_str(), dump_timestamp())),
    };

    if let Some(parent) = dump_file.parent()
        && !parent.exists()
    {
        fs::create_dir_all(parent).unwrap_or_else(|e| {
            eprintln!(
                "Error: failed to create dump output directory {}: {e}",
                parent.display()
            );
            exit(1);
        });
    }

    let url = load_database_url_for_dump(repo_root, &target);
    let mut pg = parse_database_url(&url);

    let tunnel = match target {
        DumpTarget::Local => None,
        DumpTarget::Staging => {
            let remote_port = pg.port.clone();
            pg.host = "localhost".to_string();
            pg.port = STAGING_LOCAL_PGPORT.to_string();
            Some(open_tunnel_or_exit(
                "catcolab",
                "backend-next.catcolab.org",
                STAGING_LOCAL_PGPORT,
                &remote_port,
            ))
        }
        DumpTarget::Production => {
            let remote_port = pg.port.clone();
            pg.host = "localhost".to_string();
            pg.port = PRODUCTION_LOCAL_PGPORT.to_string();
            Some(open_tunnel_or_exit(
                "catcolab",
                "backend.catcolab.org",
                PRODUCTION_LOCAL_PGPORT,
                &remote_port,
            ))
        }
    };

    println!(
        "[catcom] Dumping {} database to {}...",
        target.as_str(),
        dump_file.display()
    );

    let file = fs::File::create(&dump_file).unwrap_or_else(|e| {
        eprintln!("Error: failed to create dump file {}: {e}", dump_file.display());
        exit(1);
    });

    let mut cmd = Command::new("pg_dump");
    cmd.args(["--clean", "--if-exists", "--no-owner", "--no-privileges", "--blobs"])
        .env("PGHOST", &pg.host)
        .env("PGPORT", &pg.port)
        .env("PGUSER", &pg.user)
        .env("PGPASSWORD", &pg.password)
        .env("PGDATABASE", &pg.dbname)
        .stdout(Stdio::from(file));

    let status = status_or_exit(cmd, "failed to run pg_dump");
    ensure_success_or_exit(status, "pg_dump failed.");

    drop(tunnel);

    println!("[catcom] Dump complete: {}", dump_file.display());
}

fn dump_timestamp() -> String {
    let mut cmd = Command::new("date");
    cmd.arg("+%Y%m%d_%H%M%S");
    let out = output_or_exit(cmd, "failed to run date for dump filename timestamp");
    ensure_success_or_exit(out.status, "date failed to produce dump timestamp.");

    let ts = String::from_utf8(out.stdout).unwrap_or_else(|e| {
        eprintln!("Error: date output was not valid UTF-8: {e}");
        exit(1);
    });

    ts.trim().to_string()
}

fn load_database_url_for_dump(repo_root: &Path, target: &DumpTarget) -> String {
    match target {
        DumpTarget::Local => {
            let path = repo_root.join("packages/backend/.env");
            read_env_var_from_file(&path, "DATABASE_URL").unwrap_or_else(|| {
                eprintln!("Error: DATABASE_URL is not set in {}.", path.display());
                exit(1);
            })
        }
        DumpTarget::Staging => {
            let path = repo_root.join("infrastructure/secrets/env.next.age");
            let contents = decrypt_age_file_or_exit(&path);
            env_value_from_contents_or_exit(&contents, &path, "DATABASE_URL")
        }
        DumpTarget::Production => {
            let path = repo_root.join("infrastructure/secrets/env.prod.age");
            let contents = decrypt_age_file_or_exit(&path);
            env_value_from_contents_or_exit(&contents, &path, "DATABASE_URL")
        }
    }
}

fn decrypt_age_file_or_exit(path: &Path) -> String {
    let file_name = path.file_name().and_then(|name| name.to_str()).unwrap_or_else(|| {
        eprintln!("Error: invalid secret path {}", path.display());
        exit(1);
    });

    let parent = path.parent().unwrap_or_else(|| {
        eprintln!("Error: invalid secret path {}", path.display());
        exit(1);
    });

    let mut cmd = Command::new("agenix");
    cmd.args(["-d", file_name]).current_dir(parent);
    let output = output_or_exit(cmd, "failed to run agenix");
    ensure_success_or_exit(output.status, "agenix failed to decrypt secret file.");

    String::from_utf8(output.stdout).unwrap_or_else(|e| {
        eprintln!(
            "Error: decrypted secret file {} was not valid UTF-8: {e}",
            path.display()
        );
        exit(1);
    })
}

fn env_value_from_contents_or_exit(contents: &str, source_path: &Path, key: &str) -> String {
    for line in contents.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some((k, v)) = line.split_once('=')
            && k.trim() == key
        {
            return v.trim().to_string();
        }
    }

    eprintln!("Error: {key} is not set in {}.", source_path.display());
    exit(1);
}

fn open_tunnel_or_exit(user: &str, host: &str, local_port: &str, remote_port: &str) -> TunnelGuard {
    println!(
        "[catcom] Opening SSH tunnel: localhost:{} -> {}:{}...",
        local_port, host, remote_port
    );

    let mut cmd = Command::new("ssh");
    cmd.args([
        "-N",
        "-L",
        &format!("{}:localhost:{}", local_port, remote_port),
        &format!("{}@{}", user, host),
    ])
    .stdout(Stdio::null())
    .stderr(Stdio::null());

    let mut child = cmd.spawn().unwrap_or_else(|e| {
        eprintln!("Error: failed to open SSH tunnel to {host}: {e}");
        exit(1);
    });

    for _ in 0..100 {
        if pg_is_ready_at("localhost", local_port) {
            println!("[catcom] SSH tunnel ready.");
            return TunnelGuard { child };
        }

        if let Ok(Some(_)) = child.try_wait() {
            eprintln!("Error: SSH tunnel exited before becoming ready.");
            exit(1);
        }

        thread::sleep(Duration::from_millis(100));
    }

    let _ = child.kill();
    let _ = child.wait();
    eprintln!("Error: timed out waiting for SSH tunnel to become ready.");
    exit(1);
}

pub(crate) fn pg_is_ready_at(host: &str, port: &str) -> bool {
    Command::new("pg_isready")
        .args(["-h", host, "-p", port])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

fn pg_is_ready(pg: &PgConfig) -> bool {
    pg_is_ready_at(&pg.host, &pg.port)
}

pub(crate) fn ensure_postgres_running(pg: &PgConfig) {
    if pg_is_ready(pg) {
        println!("[catcom] PostgreSQL is already running.");
        return;
    }

    let pgdata = pgdata_dir();
    println!("[catcom] PostgreSQL is not running. Using data directory: {}", pgdata.display());

    if !pgdata.join("PG_VERSION").exists() {
        println!("[catcom] Initializing PostgreSQL data directory...");
        fs::create_dir_all(&pgdata).unwrap_or_else(|e| {
            eprintln!("Error: failed to create pgdata directory: {e}");
            exit(1);
        });

        let mut cmd = Command::new("initdb");
        cmd.args(["-D", &pgdata.to_string_lossy(), "--no-locale", "-E", "UTF8", "--auth=trust"]);
        let status = status_or_exit(cmd, "failed to run initdb");
        ensure_success_or_exit(status, "initdb failed.");
    }

    let logfile = pgdata.join("logfile");
    println!("[catcom] Starting PostgreSQL...");

    let mut cmd = Command::new("pg_ctl");
    cmd.args([
        "-D",
        &pgdata.to_string_lossy(),
        "-l",
        &logfile.to_string_lossy(),
        "-o",
        &format!("-h {} -p {} -k {}", pg.host, pg.port, pgdata.display()),
        "start",
    ]);
    let status = status_or_exit(cmd, "failed to run pg_ctl");

    ensure_success_or_exit_with(status, || {
        eprintln!("Error: pg_ctl start failed. Check logs at: {}", logfile.display());
    });

    print!("[catcom] Waiting for PostgreSQL to start");
    for _ in 0..50 {
        if pg_is_ready(pg) {
            println!(" ready.");
            return;
        }
        print!(".");
        thread::sleep(Duration::from_millis(200));
    }

    eprintln!("\nError: PostgreSQL did not become ready in time.");
    eprintln!("Check logs at: {}", logfile.display());
    exit(1);
}

pub(crate) fn ensure_database_and_user(pg: &PgConfig) {
    println!("[catcom] Ensuring database user and database exist...");

    // To create a role we must connect as a superuser, not as the (possibly
    // nonexistent) target role.
    let create_user_sql = format!(
        "DO $$ BEGIN \
            IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = '{}') THEN \
                CREATE ROLE {} WITH LOGIN PASSWORD '{}'; \
            END IF; \
        END $$;",
        pg.user, pg.user, pg.password
    );

    if !try_run_psql_as_superuser(pg, "postgres", &create_user_sql) {
        eprintln!(
            "[catcom] Warning: could not ensure role '{}' exists (this is fine if it already does).",
            pg.user
        );
    }

    // Check whether the database already exists (via superuser, since the
    // target role may have just been created and might not own `postgres`).
    let check_sql = format!("SELECT 1 FROM pg_database WHERE datname = '{}'", pg.dbname);
    let db_exists = {
        // Try as the target user first.
        let mut cmd = Command::new("psql");
        cmd.args([
            "-h", &pg.host, "-p", &pg.port, "-U", &pg.user, "-d", "postgres", "-tAc", &check_sql,
        ])
        .env("PGPASSWORD", &pg.password);
        match cmd.output() {
            Ok(out) if out.status.success() => {
                String::from_utf8_lossy(&out.stdout).trim().contains('1')
            }
            _ => {
                // Fall back to superuser for the check.
                let os_user = env::var("USER").unwrap_or_default();
                let users: Vec<&str> =
                    [os_user.as_str(), "postgres"].into_iter().filter(|u| !u.is_empty()).collect();
                let mut found = false;
                for user in users {
                    let mut cmd = Command::new("psql");
                    cmd.args([
                        "-h", &pg.host, "-p", &pg.port, "-U", user, "-d", "postgres", "-tAc",
                        &check_sql,
                    ]);
                    if let Ok(out) = cmd.output() {
                        if out.status.success() {
                            found = String::from_utf8_lossy(&out.stdout).trim().contains('1');
                            break;
                        }
                    }
                }
                found
            }
        }
    };

    if !db_exists {
        println!("[catcom] Creating database '{}'...", pg.dbname);

        // Try createdb as the target user first; fall back to superuser.
        let mut cmd = Command::new("createdb");
        cmd.args(["-h", &pg.host, "-p", &pg.port, "-U", &pg.user, "-O", &pg.user, &pg.dbname])
            .env("PGPASSWORD", &pg.password);
        let status = status_or_exit(cmd, "failed to run createdb");

        if !status.success() {
            // Retry with superuser.
            let su = superuser_name();
            let mut cmd = Command::new("createdb");
            cmd.args([
                "-h", &pg.host, "-p", &pg.port, "-U", &su, "-O", &pg.user, &pg.dbname,
            ]);
            let status = status_or_exit(cmd, "failed to run createdb as superuser");
            ensure_success_or_exit(status, "createdb failed.");
        }
    }

    let grant_sql = format!("GRANT ALL ON SCHEMA public TO {};", pg.user);
    // Try as target user first, fall back to superuser.
    if !try_run_psql(pg, &pg.dbname, &grant_sql) {
        if !try_run_psql_as_superuser(pg, &pg.dbname, &grant_sql) {
            eprintln!(
                "[catcom] Warning: could not grant schema permissions (this is fine if already granted)."
            );
        }
    }

    println!("[catcom] Database ready.");
}

/// Return the best-guess superuser name: the current OS user, falling back to
/// `postgres`.
fn superuser_name() -> String {
    env::var("USER").unwrap_or_else(|_| "postgres".to_string())
}

/// Stop PostgreSQL (if running) and remove the local data directory.
pub(crate) fn stop_and_clear_db() {
    let pgdata = pgdata_dir();

    // Try to stop PostgreSQL if the data directory exists.
    if pgdata.join("PG_VERSION").exists() {
        println!("[catcom] Stopping PostgreSQL...");
        let mut cmd = Command::new("pg_ctl");
        cmd.args(["-D", &pgdata.to_string_lossy(), "stop", "-m", "fast"]);
        match cmd.status() {
            Ok(status) if status.success() => {
                println!("[catcom] PostgreSQL stopped.");
            }
            _ => {
                println!("[catcom] PostgreSQL was not running (or already stopped).");
            }
        }
    } else {
        println!("[catcom] No PostgreSQL data directory found.");
    }

    if pgdata.exists() {
        println!("[catcom] Removing data directory: {}", pgdata.display());
        fs::remove_dir_all(&pgdata).unwrap_or_else(|e| {
            eprintln!("Error: failed to remove data directory: {e}");
            exit(1);
        });
        println!("[catcom] Database cleared.");
    } else {
        println!("[catcom] Nothing to clear.");
    }
}

/// Run a SQL statement as a superuser against the given database.
///
/// Tries the current OS user first (works for catcom-managed PG started with
/// `--auth=trust`), then falls back to the `postgres` user (typical system PG
/// superuser).
fn try_run_psql_as_superuser(pg: &PgConfig, database: &str, sql: &str) -> bool {
    // First try: current OS user (superuser on catcom-managed instances).
    let os_user = env::var("USER").unwrap_or_default();
    if !os_user.is_empty() {
        let mut cmd = Command::new("psql");
        cmd.args(["-h", &pg.host, "-p", &pg.port, "-U", &os_user, "-d", database, "-c", sql])
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if let Ok(status) = cmd.status() {
            if status.success() {
                return true;
            }
        }
    }

    // Second try: the conventional `postgres` superuser.
    let mut cmd = Command::new("psql");
    cmd.args(["-h", &pg.host, "-p", &pg.port, "-U", "postgres", "-d", database, "-c", sql])
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Ok(status) = cmd.status() {
        if status.success() {
            return true;
        }
    }

    false
}

fn try_run_psql(pg: &PgConfig, database: &str, sql: &str) -> bool {
    let mut cmd = Command::new("psql");
    cmd.args(["-h", &pg.host, "-p", &pg.port, "-U", &pg.user, "-d", database, "-c", sql])
        .env("PGPASSWORD", &pg.password)
        .stdout(Stdio::null());
    let status = status_or_exit(cmd, "failed to run psql");

    status.success()
}
