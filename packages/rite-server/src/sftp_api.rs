//! SFTP and local-file routes (ADR 0034).
//!
//! `/api/sftp/*` opens and drives an SFTP session on a saved machine. On the desktop these
//! are served by the client's own server even in a remote context (ADR 0011 §4, joined in
//! `should_serve_locally`), so the connection leaves from the user's network with the
//! user's vault — the same rule a terminal follows.
//!
//! `/api/files/local/*` is the client's own disk. It exists for the desktop, whose
//! server runs on the user's machine; an instance with member accounts refuses it, so a
//! browser never browses the disk of the server it is signed into (§2).
//!
//! Downloads and uploads stream (§4): nothing here reads a file whole.

use std::path::{Path as FsPath, PathBuf};

use axum::body::Body;
use futures_util::StreamExt;
use rite_core::sftp::{self, EntryKind, FailureKind, Listing, RemoteEntry, SftpConnection};
use tokio::io::AsyncWriteExt;
use tokio_util::io::ReaderStream;

use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OpenReq {
    connection_id: String,
    /// A password or passphrase typed for this session only, when the record keeps none.
    session_secret: Option<String>,
}

/// Open an SFTP session on a saved machine: `{ sftpId, home }`.
pub(crate) async fn open(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Json(req): Json<OpenReq>,
) -> Result<Response, AppError> {
    let owner = host_key_owner(as_user(&user));
    let (id, home) = if let Some(server) = state.remote_context() {
        let Some(key) = state.vault_key() else {
            return Ok(vault_locked());
        };
        let input = vault_conn::get_input(&state, &server, &key, &req.connection_id)
            .await?
            .ok_or_else(|| AppError(anyhow::anyhow!("connection not found")))?;
        let (connection, auth) = vault_conn::to_connection(&req.connection_id, input)?;
        let jumps =
            vault_conn::resolve_jump_chain(&state, &server, &key, connection.jump.as_deref())
                .await?;
        state
            .sessions
            .open_sftp_with(
                connection,
                auth,
                state.events_for(as_user(&user)),
                state.interactive_provider(as_user(&user)),
                jumps,
                &owner,
            )
            .await?
    } else {
        state
            .sessions
            .open_sftp(
                &req.connection_id,
                state.events_for(as_user(&user)),
                state.interactive_provider(as_user(&user)),
                req.session_secret.clone(),
                &owner,
            )
            .await?
    };
    state.record_session_owner(&id, as_user(&user));
    Ok(Json(json!({ "sftpId": id, "home": home })).into_response())
}

/// Open an SFTP session on a target the client decrypted itself: `{ sftpId, home }`.
///
/// The browser on a shared instance, and the desktop in a remote context, hold the
/// decrypted record — the server cannot read the vault (ADR 0011). So this is Quick SSH's
/// route with a files channel instead of a shell: the same request, the same gate (an
/// instance may forbid ad-hoc targets, and a collection item is checked against
/// membership), the same refusal of a key path on a server.
pub(crate) async fn open_quick(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Json(req): Json<QuickSshReq>,
) -> Result<Response, AppError> {
    if !ad_hoc_target_allowed(
        &state,
        as_user(&user),
        req.collection_id.as_deref().zip(req.item_id.as_deref()),
    )
    .await?
    {
        return Ok(ad_hoc_refusal());
    }
    let auth = match quick_auth(&state, req.auth_method.clone()) {
        Ok(auth) => auth,
        Err(refusal) => return Ok(refusal.into_response()),
    };
    let hops = match quick_hops(&state, req.jumps) {
        Ok(hops) => hops,
        Err(refusal) => return Ok(refusal.into_response()),
    };
    let connection = quick_connection("quick", &req.host, req.port, &req.username, auth.clone());
    let (id, home) = state
        .sessions
        .open_sftp_with(
            connection,
            auth,
            state.events_for(as_user(&user)),
            state.interactive_provider(as_user(&user)),
            hops,
            &host_key_owner(as_user(&user)),
        )
        .await?;
    state.record_session_owner(&id, as_user(&user));
    Ok(Json(json!({ "sftpId": id, "home": home })).into_response())
}

/// Close an SFTP session.
pub(crate) async fn close(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Path(id): Path<String>,
) -> Response {
    if !state.owns_session(&id, as_user(&user)) {
        return no_session();
    }
    let closed = state.sessions.close_sftp(&id).await;
    state.forget_session(&id);
    if closed {
        StatusCode::NO_CONTENT.into_response()
    } else {
        no_session()
    }
}

#[derive(Deserialize)]
pub(crate) struct PathQuery {
    path: Option<String>,
}

/// A remote directory: `{ path, entries }`. No path means where the session started.
pub(crate) async fn list(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Path(id): Path<String>,
    Query(q): Query<PathQuery>,
) -> Response {
    let Some(conn) = session(&state, &id, as_user(&user)).await else {
        return no_session();
    };
    match conn.list(q.path.as_deref().unwrap_or("")).await {
        Ok(listing) => Json(listing).into_response(),
        Err(e) => failure(e),
    }
}

/// A remote file, streamed.
pub(crate) async fn download(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Path(id): Path<String>,
    Query(q): Query<PathQuery>,
) -> Response {
    let Some(conn) = session(&state, &id, as_user(&user)).await else {
        return no_session();
    };
    let Some(path) = q.path.filter(|p| !p.is_empty()) else {
        return bad_request("a path is required");
    };
    stream_file(&conn, &path).await
}

/// A file of the machine as a download: streamed from SFTP in chunks, at the pace the
/// reader takes them, so a 30 GB file costs this server a buffer, not 30 GB.
async fn stream_file(conn: &SftpConnection, path: &str) -> Response {
    let (file, size) = match conn.open_read(path).await {
        Ok(f) => f,
        Err(e) => return failure(e),
    };
    let name = sftp::split(path).map(|(_, n)| n).unwrap_or("download");
    let mut response = Body::from_stream(ReaderStream::new(file)).into_response();
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    if let Ok(v) = HeaderValue::from_str(&content_disposition(name)) {
        headers.insert(header::CONTENT_DISPOSITION, v);
    }
    if let Some(size) = size {
        headers.insert(header::CONTENT_LENGTH, HeaderValue::from(size));
    }
    response
}

/// How long a download ticket can be used: long enough to follow the link it is handed in,
/// too short to be worth stealing from a log.
const TICKET_TTL: std::time::Duration = std::time::Duration::from_secs(30);

struct Ticket {
    sftp_id: String,
    path: String,
    expires: std::time::Instant,
}

fn tickets() -> &'static std::sync::Mutex<std::collections::HashMap<String, Ticket>> {
    static TICKETS: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, Ticket>>,
    > = std::sync::OnceLock::new();
    TICKETS.get_or_init(Default::default)
}

#[derive(Deserialize)]
pub(crate) struct TicketReq {
    path: String,
}

/// A one-time ticket for one file: what lets a browser download it with a plain link.
///
/// A link cannot carry the bearer token, so the page used to fetch the file itself and
/// hold every byte before handing it over — a large file filled the tab's memory. With a
/// ticket the browser downloads on its own, straight to disk. The ticket is the session's
/// say-so for this file only, once, for [`TICKET_TTL`]; the token never enters a URL.
pub(crate) async fn download_ticket(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Path(id): Path<String>,
    Json(req): Json<TicketReq>,
) -> Response {
    if session(&state, &id, as_user(&user)).await.is_none() {
        return no_session();
    }
    if req.path.is_empty() {
        return bad_request("a path is required");
    }
    let ticket = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    let now = std::time::Instant::now();
    let mut all = tickets().lock().unwrap();
    all.retain(|_, t| t.expires > now);
    all.insert(
        ticket.clone(),
        Ticket {
            sftp_id: id,
            path: req.path,
            expires: now + TICKET_TTL,
        },
    );
    Json(json!({ "ticket": ticket, "expiresIn": TICKET_TTL.as_secs() })).into_response()
}

#[derive(Deserialize)]
pub(crate) struct FetchQuery {
    ticket: String,
}

/// The download a ticket names. No session is asked for: the ticket is the credential,
/// taken on first use whatever happens next, and good for its own session and file only.
pub(crate) async fn fetch(
    State(state): State<ServerState>,
    Path(id): Path<String>,
    Query(q): Query<FetchQuery>,
) -> Response {
    let taken = tickets().lock().unwrap().remove(&q.ticket);
    let Some(ticket) = taken.filter(|t| t.sftp_id == id && t.expires > std::time::Instant::now())
    else {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "this download link has been used or has expired" })),
        )
            .into_response();
    };
    let Some(conn) = state.sessions.sftp(&id).await else {
        return no_session();
    };
    stream_file(&conn, &ticket.path).await
}

#[derive(Deserialize)]
pub(crate) struct UploadQuery {
    dir: String,
    name: String,
    #[serde(default)]
    overwrite: bool,
}

/// Write the request body to `dir/name`: `{ path }`. Refused with 409 when the name is
/// taken and `overwrite` is not set; a failed or interrupted upload leaves no file.
pub(crate) async fn upload(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Path(id): Path<String>,
    Query(q): Query<UploadQuery>,
    body: Body,
) -> Response {
    let Some(conn) = session(&state, &id, as_user(&user)).await else {
        return no_session();
    };
    let mut upload = match conn.begin_upload(&q.dir, &q.name, q.overwrite).await {
        Ok(u) => u,
        Err(e) => return failure(e),
    };
    let mut stream = body.into_data_stream();
    while let Some(chunk) = stream.next().await {
        let written = match chunk {
            Ok(bytes) => upload
                .file
                .write_all(&bytes)
                .await
                .map_err(anyhow::Error::from),
            Err(e) => Err(anyhow::anyhow!("the upload was interrupted: {e}")),
        };
        if let Err(e) = written {
            conn.abort_upload(upload).await;
            return failure(e);
        }
    }
    if let Err(e) = upload.file.shutdown().await {
        conn.abort_upload(upload).await;
        return failure(e.into());
    }
    match conn.finish_upload(upload).await {
        Ok(path) => Json(json!({ "path": path })).into_response(),
        Err(e) => failure(e),
    }
}

#[derive(Deserialize)]
pub(crate) struct MkdirReq {
    dir: String,
    name: String,
}

pub(crate) async fn mkdir(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Path(id): Path<String>,
    Json(req): Json<MkdirReq>,
) -> Response {
    let Some(conn) = session(&state, &id, as_user(&user)).await else {
        return no_session();
    };
    match conn.mkdir(&req.dir, &req.name).await {
        Ok(path) => Json(json!({ "path": path })).into_response(),
        Err(e) => failure(e),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RenameReq {
    path: String,
    new_name: String,
}

pub(crate) async fn rename(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Path(id): Path<String>,
    Json(req): Json<RenameReq>,
) -> Response {
    let Some(conn) = session(&state, &id, as_user(&user)).await else {
        return no_session();
    };
    match conn.rename(&req.path, &req.new_name).await {
        Ok(path) => Json(json!({ "path": path })).into_response(),
        Err(e) => failure(e),
    }
}

#[derive(Deserialize)]
pub(crate) struct ChmodReq {
    path: String,
    mode: u32,
}

#[derive(Deserialize)]
pub(crate) struct TouchReq {
    dir: String,
    name: String,
}

pub(crate) async fn chmod(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Path(id): Path<String>,
    Json(req): Json<ChmodReq>,
) -> Response {
    let Some(conn) = session(&state, &id, as_user(&user)).await else {
        return no_session();
    };
    match conn.chmod(&req.path, req.mode).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => failure(e),
    }
}

pub(crate) async fn touch(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Path(id): Path<String>,
    Json(req): Json<TouchReq>,
) -> Response {
    let Some(conn) = session(&state, &id, as_user(&user)).await else {
        return no_session();
    };
    match conn.touch(&req.dir, &req.name).await {
        Ok(path) => Json(json!({ "path": path })).into_response(),
        Err(e) => failure(e),
    }
}

/// Set the permission bits of an entry on this computer.
pub(crate) async fn local_chmod(
    State(state): State<ServerState>,
    Json(req): Json<ChmodReq>,
) -> Response {
    if !state.local_disk || state.accounts {
        return local_disk_refused();
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let perms = std::fs::Permissions::from_mode(req.mode & 0o7777);
        match tokio::fs::set_permissions(&req.path, perms).await {
            Ok(()) => StatusCode::NO_CONTENT.into_response(),
            Err(e) => io_failure(e),
        }
    }
    #[cfg(not(unix))]
    {
        let _ = req;
        bad_request("permissions are a Unix notion")
    }
}

/// Make an empty file on this computer; a taken name is refused.
pub(crate) async fn local_touch(
    State(state): State<ServerState>,
    Json(req): Json<TouchReq>,
) -> Response {
    if !state.local_disk || state.accounts {
        return local_disk_refused();
    }
    if let Err(e) = sftp::check_name(&req.name) {
        return failure(e.into());
    }
    let target = FsPath::new(&req.dir).join(&req.name);
    match tokio::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&target)
        .await
    {
        Ok(_) => Json(json!({ "path": target.to_string_lossy() })).into_response(),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            failure(sftp::SftpRefusal::Exists(target.to_string_lossy().into_owned()).into())
        }
        Err(e) => io_failure(e),
    }
}

#[derive(Deserialize)]
pub(crate) struct DeleteReq {
    path: String,
    #[serde(default)]
    recursive: bool,
}

pub(crate) async fn remove(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Path(id): Path<String>,
    Json(req): Json<DeleteReq>,
) -> Response {
    let Some(conn) = session(&state, &id, as_user(&user)).await else {
        return no_session();
    };
    match conn.remove(&req.path, req.recursive).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => failure(e),
    }
}

#[derive(Deserialize)]
#[serde(tag = "side", rename_all = "camelCase")]
pub(crate) enum Source {
    Local {
        path: String,
    },
    #[serde(rename_all = "camelCase")]
    Remote {
        sftp_id: String,
        path: String,
    },
}

#[derive(Deserialize)]
#[serde(tag = "side", rename_all = "camelCase")]
pub(crate) enum Target {
    Local {
        dir: String,
    },
    #[serde(rename_all = "camelCase")]
    Remote {
        sftp_id: String,
        dir: String,
    },
}

fn io_failure(e: std::io::Error) -> Response {
    let status = match e.kind() {
        std::io::ErrorKind::NotFound => StatusCode::NOT_FOUND,
        std::io::ErrorKind::PermissionDenied => StatusCode::FORBIDDEN,
        _ => StatusCode::BAD_REQUEST,
    };
    (status, Json(json!({ "error": e.to_string() }))).into_response()
}

/// A directory on this computer: `{ path, entries }`, the same shape as a remote one.
/// No path means the home directory.
pub(crate) async fn local_list(
    State(state): State<ServerState>,
    Query(q): Query<PathQuery>,
) -> Response {
    if !state.local_disk || state.accounts {
        return local_disk_refused();
    }
    let path = match q.path.filter(|p| !p.is_empty()) {
        Some(p) => PathBuf::from(p),
        None => dirs::home_dir().unwrap_or_else(|| PathBuf::from("/")),
    };
    match tokio::task::spawn_blocking(move || read_local_dir(&path)).await {
        Ok(Ok(listing)) => Json(listing).into_response(),
        Ok(Err(e)) => {
            let status = match e.kind() {
                std::io::ErrorKind::NotFound => StatusCode::NOT_FOUND,
                std::io::ErrorKind::PermissionDenied => StatusCode::FORBIDDEN,
                _ => StatusCode::BAD_REQUEST,
            };
            (status, Json(json!({ "error": e.to_string() }))).into_response()
        }
        Err(e) => AppError(e.into()).into_response(),
    }
}

/// Refused on an instance with member accounts: this computer's disk is the desktop's.
fn local_disk_refused() -> Response {
    (
        StatusCode::FORBIDDEN,
        Json(json!({
            "error": "this computer's files are the desktop client's own; a server on its own never shows its disk"
        })),
    )
        .into_response()
}

/// Create a folder on this computer: `{ path }`.
pub(crate) async fn local_mkdir(
    State(state): State<ServerState>,
    Json(req): Json<MkdirReq>,
) -> Response {
    if !state.local_disk || state.accounts {
        return local_disk_refused();
    }
    if let Err(e) = sftp::check_name(&req.name) {
        return failure(e.into());
    }
    let target = FsPath::new(&req.dir).join(&req.name);
    if tokio::fs::try_exists(&target).await.unwrap_or(false) {
        return failure(sftp::SftpRefusal::Exists(target.to_string_lossy().into_owned()).into());
    }
    match tokio::fs::create_dir(&target).await {
        Ok(()) => Json(json!({ "path": target.to_string_lossy() })).into_response(),
        Err(e) => io_failure(e),
    }
}

/// Rename an entry on this computer, in its own folder: `{ path }`.
pub(crate) async fn local_rename(
    State(state): State<ServerState>,
    Json(req): Json<RenameReq>,
) -> Response {
    if !state.local_disk || state.accounts {
        return local_disk_refused();
    }
    if let Err(e) = sftp::check_name(&req.new_name) {
        return failure(e.into());
    }
    let from = FsPath::new(&req.path);
    let Some(parent) = from.parent() else {
        return bad_request("nothing to rename");
    };
    let target = parent.join(&req.new_name);
    if tokio::fs::try_exists(&target).await.unwrap_or(false) {
        return failure(sftp::SftpRefusal::Exists(target.to_string_lossy().into_owned()).into());
    }
    match tokio::fs::rename(from, &target).await {
        Ok(()) => Json(json!({ "path": target.to_string_lossy() })).into_response(),
        Err(e) => io_failure(e),
    }
}

/// Delete an entry on this computer — a folder with what it holds when `recursive`, never
/// `/` or the home directory.
pub(crate) async fn local_remove(
    State(state): State<ServerState>,
    Json(req): Json<DeleteReq>,
) -> Response {
    if !state.local_disk || state.accounts {
        return local_disk_refused();
    }
    let path = PathBuf::from(&req.path);
    let meta = match tokio::fs::symlink_metadata(&path).await {
        Ok(m) => m,
        Err(e) => return io_failure(e),
    };
    if !meta.is_dir() {
        return match tokio::fs::remove_file(&path).await {
            Ok(()) => StatusCode::NO_CONTENT.into_response(),
            Err(e) => io_failure(e),
        };
    }
    let canonical = tokio::fs::canonicalize(&path).await.unwrap_or(path.clone());
    let home = dirs::home_dir();
    if req.recursive {
        if canonical.parent().is_none() || home.as_deref() == Some(canonical.as_path()) {
            return failure(
                sftp::SftpRefusal::Forbidden(format!(
                    "refusing to delete {} with everything in it",
                    canonical.display()
                ))
                .into(),
            );
        }
        // `remove_dir_all` removes a link inside, not what it points to.
        return match tokio::fs::remove_dir_all(&path).await {
            Ok(()) => StatusCode::NO_CONTENT.into_response(),
            Err(e) => io_failure(e),
        };
    }
    match tokio::fs::remove_dir(&path).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) if e.kind() == std::io::ErrorKind::DirectoryNotEmpty => {
            failure(sftp::SftpRefusal::NotEmpty(req.path.clone()).into())
        }
        Err(e) => io_failure(e),
    }
}

/// Read a local directory into the listing shape the remote side uses.
pub(crate) fn read_local_dir(path: &FsPath) -> std::io::Result<Listing> {
    let path = std::fs::canonicalize(path)?;
    let mut entries = Vec::new();
    for entry in std::fs::read_dir(&path)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        // The entry's own type: a link is reported as a link, not as what it points to.
        let Ok(meta) = std::fs::symlink_metadata(entry.path()) else {
            continue;
        };
        let file_type = meta.file_type();
        let kind = if file_type.is_dir() {
            EntryKind::Dir
        } else if file_type.is_symlink() {
            EntryKind::Symlink
        } else if file_type.is_file() {
            EntryKind::File
        } else {
            EntryKind::Other
        };
        let target_is_dir = kind == EntryKind::Symlink && entry.path().is_dir();
        #[cfg(unix)]
        let permissions = {
            use std::os::unix::fs::PermissionsExt;
            Some(meta.permissions().mode())
        };
        #[cfg(not(unix))]
        let permissions = None;
        entries.push(RemoteEntry {
            name,
            kind,
            size: if kind == EntryKind::Dir {
                0
            } else {
                meta.len()
            },
            modified: meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs()),
            permissions,
            target_is_dir,
        });
    }
    sftp::sort_entries(&mut entries);
    Ok(Listing {
        path: path.to_string_lossy().into_owned(),
        entries,
        refused: Vec::new(),
    })
}

/// The SFTP session `id`, if it exists and is this user's.
async fn session(
    state: &ServerState,
    id: &str,
    user: Option<&User>,
) -> Option<Arc<sftp::SftpConnection>> {
    if !state.owns_session(id, user) {
        return None;
    }
    state.sessions.sftp(id).await
}

fn no_session() -> Response {
    (
        StatusCode::NOT_FOUND,
        Json(json!({ "error": "no such SFTP session" })),
    )
        .into_response()
}

fn bad_request(why: &str) -> Response {
    (StatusCode::BAD_REQUEST, Json(json!({ "error": why }))).into_response()
}

/// A failed SFTP call, with the status its meaning calls for.
pub(crate) fn failure(e: anyhow::Error) -> Response {
    let status = match sftp::classify(&e) {
        FailureKind::NotFound => StatusCode::NOT_FOUND,
        FailureKind::Denied => StatusCode::FORBIDDEN,
        FailureKind::Exists => StatusCode::CONFLICT,
        FailureKind::BadRequest => StatusCode::BAD_REQUEST,
        FailureKind::Other => {
            tracing::warn!("[sftp] request failed: {e:#}");
            StatusCode::BAD_GATEWAY
        }
    };
    (status, Json(json!({ "error": format!("{e:#}") }))).into_response()
}

/// `attachment` with the name in both forms: a plain one with anything risky replaced,
/// and the exact UTF-8 one (RFC 6266 / 5987) that browsers prefer.
fn content_disposition(name: &str) -> String {
    let plain: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_graphic() && c != '"' && c != '\\' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let encoded: String = name
        .bytes()
        .map(|b| {
            if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
                (b as char).to_string()
            } else {
                format!("%{b:02X}")
            }
        })
        .collect();
    format!("attachment; filename=\"{plain}\"; filename*=UTF-8''{encoded}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn content_disposition_keeps_the_exact_name_and_a_safe_fallback() {
        assert_eq!(
            content_disposition("app.tar.gz"),
            "attachment; filename=\"app.tar.gz\"; filename*=UTF-8''app.tar.gz"
        );
        let h = content_disposition("rapport \"été\".pdf");
        assert!(
            h.starts_with("attachment; filename=\"rapport___t__.pdf\""),
            "{h}"
        );
        assert!(
            h.ends_with("filename*=UTF-8''rapport%20%22%C3%A9t%C3%A9%22.pdf"),
            "{h}"
        );
    }

    #[test]
    fn a_local_listing_has_the_remote_shape() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join("sub")).unwrap();
        std::fs::write(dir.path().join("b.txt"), b"hello").unwrap();
        std::fs::write(dir.path().join("A.txt"), b"").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(dir.path().join("sub"), dir.path().join("link")).unwrap();

        let listing = read_local_dir(dir.path()).unwrap();
        let names: Vec<_> = listing.entries.iter().map(|e| e.name.as_str()).collect();
        #[cfg(unix)]
        assert_eq!(names, ["link", "sub", "A.txt", "b.txt"]);
        let b = listing.entries.iter().find(|e| e.name == "b.txt").unwrap();
        assert_eq!((b.kind, b.size), (EntryKind::File, 5));
        #[cfg(unix)]
        {
            let link = listing.entries.iter().find(|e| e.name == "link").unwrap();
            assert_eq!(link.kind, EntryKind::Symlink);
            assert!(link.target_is_dir);
        }
        assert!(read_local_dir(&dir.path().join("missing")).is_err());
    }
}
