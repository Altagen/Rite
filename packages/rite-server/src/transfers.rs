//! Transfers in the background (ADR 0034 §5, §7, §8): a file or a directory, between any
//! two sides — this computer and machines — with progress, cancellation and one question
//! when the name is taken.
//!
//! `POST /api/transfers` plans the copy (walks a directory to know its size), starts it,
//! and answers with an id; `GET /api/transfers` is what the transfer panel polls;
//! `DELETE /api/transfers/{id}` cancels. Bytes stream through this server in chunks and
//! never through the page. A file is written under a temporary name and renamed into place,
//! so a cancelled or failed copy never leaves a partial file under the name asked for.

use std::collections::HashMap;
use std::path::{Path as FsPath, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use rite_core::sftp::{self, EntryKind, SftpConnection};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use super::*;

/// What to do when the name is already taken where the copy lands.
#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) enum OnConflict {
    /// Refuse with 409, so the person can choose.
    #[default]
    Ask,
    /// Replace a file; merge into a folder, replacing the files that collide.
    Replace,
    /// Copy under a free name: `report (1).pdf`.
    KeepBoth,
    /// Do nothing.
    Skip,
}

/// Copy, or move: on the same machine a move is a rename; between two it is a copy, and
/// the original is deleted only once the whole copy has landed.
#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Mode {
    #[default]
    Copy,
    Move,
}

#[derive(Deserialize)]
pub(crate) struct StartReq {
    from: sftp_api::Source,
    to: sftp_api::Target,
    #[serde(default, rename = "onConflict")]
    on_conflict: OnConflict,
    #[serde(default)]
    mode: Mode,
    /// A folder as one `.tar.gz` stream rather than file by file. Absent: chosen for a
    /// folder of [`ARCHIVE_FROM`] files or more when a machine is involved and has `tar`.
    #[serde(default)]
    archive: Option<bool>,
}

/// From how many files a folder travels as an archive. Each file is a round trip over
/// SFTP; a `tar` stream costs one, whatever the count.
const ARCHIVE_FROM: u64 = 200;

#[derive(Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Phase {
    Running,
    Done,
    Failed,
    Cancelled,
}

/// One transfer, as the panel shows it.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct View {
    id: String,
    name: String,
    state: Phase,
    bytes: u64,
    total: u64,
    files_done: u64,
    files_total: u64,
    /// Where it landed (or is landing): the path of the copy.
    path: String,
    /// A move: the original goes once the copy is complete.
    moving: bool,
    /// One `.tar.gz` stream: `bytes` counts it compressed, and `total` is unknown (0).
    archive: bool,
    error: Option<String>,
}

struct Job {
    id: String,
    owner: Option<String>,
    name: String,
    path: String,
    moving: bool,
    archive: bool,
    total: u64,
    files_total: u64,
    bytes: AtomicU64,
    files_done: AtomicU64,
    cancel: AtomicBool,
    outcome: Mutex<(Phase, Option<String>, Option<Instant>)>,
}

impl Job {
    fn view(&self) -> View {
        let (state, error, _) = self.outcome.lock().unwrap().clone();
        View {
            id: self.id.clone(),
            name: self.name.clone(),
            state,
            bytes: self.bytes.load(Ordering::Relaxed),
            total: self.total,
            files_done: self.files_done.load(Ordering::Relaxed),
            files_total: self.files_total,
            path: self.path.clone(),
            moving: self.moving,
            archive: self.archive,
            error,
        }
    }
    fn finish(&self, state: Phase, error: Option<String>) {
        *self.outcome.lock().unwrap() = (state, error, Some(Instant::now()));
    }
}

fn jobs() -> &'static Mutex<HashMap<String, Arc<Job>>> {
    static JOBS: OnceLock<Mutex<HashMap<String, Arc<Job>>>> = OnceLock::new();
    JOBS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// How long a finished transfer stays listed, so the panel can show how it ended.
const KEEP_FINISHED: Duration = Duration::from_secs(600);

/// One side of a copy, resolved.
#[derive(Clone)]
enum Side {
    Local,
    Remote(Arc<SftpConnection>),
}

/// One entry of a planned copy, relative to the item being copied (`""` is the item).
struct Entry {
    rel: String,
    dir: bool,
    size: u64,
}

pub(crate) async fn start(
    State(state): State<ServerState>,
    user: Option<Extension<Arc<User>>>,
    Json(req): Json<StartReq>,
) -> Response {
    let user = as_user(&user);
    let refused_local = || {
        (
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "this computer's files are the desktop client's own" })),
        )
            .into_response()
    };
    let resolve = |sftp_id: &str| {
        let state = state.clone();
        let id = sftp_id.to_string();
        let user = user.cloned();
        async move {
            if !state.owns_session(&id, user.as_ref()) {
                return None;
            }
            state.sessions.sftp(&id).await
        }
    };
    let (src, src_path) = match &req.from {
        sftp_api::Source::Local { path } => {
            if !state.local_disk || state.accounts {
                return refused_local();
            }
            (Side::Local, path.clone())
        }
        sftp_api::Source::Remote { sftp_id, path } => match resolve(sftp_id).await {
            Some(c) => (Side::Remote(c), path.clone()),
            None => return no_session(),
        },
    };
    let (dst, dst_dir) = match &req.to {
        sftp_api::Target::Local { dir } => {
            if !state.local_disk || state.accounts {
                return refused_local();
            }
            (Side::Local, dir.clone())
        }
        sftp_api::Target::Remote { sftp_id, dir } => match resolve(sftp_id).await {
            Some(c) => (Side::Remote(c), dir.clone()),
            None => return no_session(),
        },
    };

    let name = base_name(&src_path);
    if let Err(e) = sftp::check_name(&name) {
        return bad_request(&e.to_string());
    }
    // The top-level name: the one question, asked before anything is written.
    let mut target_name = name.clone();
    let mut replace = false;
    if exists(&dst, &join_any(&dst, &dst_dir, &name)).await {
        match req.on_conflict {
            OnConflict::Ask => {
                return (
                    StatusCode::CONFLICT,
                    Json(json!({ "error": format!("{name} already exists there"), "conflict": name })),
                )
                    .into_response();
            }
            OnConflict::Skip => return Json(json!({ "skipped": true })).into_response(),
            OnConflict::Replace => replace = true,
            OnConflict::KeepBoth => {
                let mut n = 1;
                loop {
                    let candidate = numbered(&name, n);
                    if !exists(&dst, &join_any(&dst, &dst_dir, &candidate)).await {
                        target_name = candidate;
                        break;
                    }
                    n += 1;
                }
            }
        }
    }

    let moving = req.mode == Mode::Move;
    let target = join_any(&dst, &dst_dir, &target_name);
    if moving {
        if let Err(why) = may_move(&src, &src_path) {
            return bad_request(&why);
        }
        if same_machine(&src, &dst) {
            let inside = format!("{}/", src_path.trim_end_matches('/'));
            if target.starts_with(&inside) {
                return bad_request("a folder cannot move into itself");
            }
            // A rename, unless it would replace a folder: that is a merge, and a merge is
            // a copy of what collides followed by the original's removal.
            if !(replace && is_dir(&dst, &target).await) {
                match rename_on(&src, &src_path, &target, replace).await {
                    Ok(true) => {
                        return Json(json!({ "moved": true, "path": target })).into_response();
                    }
                    Ok(false) => {} // another filesystem on this computer: copy, then delete
                    Err(e) => return sftp_api::failure(e),
                }
            }
        }
    }

    let plan = match walk(&src, &src_path).await {
        Ok(p) => p,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": format!("{e:#}") })),
            )
                .into_response();
        }
    };
    // A link chosen as the item: links are never followed, so there is nothing to copy —
    // and a move would have removed the link with nothing landed in its place.
    if plan.is_empty() {
        return bad_request("a link is not copied: copy what it points to");
    }
    let total: u64 = plan.iter().map(|e| e.size).sum();
    let files_total = plan.iter().filter(|e| !e.dir).count() as u64;
    let is_folder = plan.first().is_some_and(|e| e.dir);
    let archive = match req.archive {
        Some(false) => false,
        Some(true) | None if !is_folder || matches!((&src, &dst), (Side::Local, Side::Local)) => {
            if req.archive == Some(true) {
                return bad_request(
                    "only a folder going to or from a machine travels as an archive",
                );
            }
            false
        }
        wanted => {
            let enough = wanted == Some(true) || files_total >= ARCHIVE_FROM;
            let tools = |side: &Side| {
                let side = side.clone();
                async move {
                    match side {
                        Side::Local => true,
                        Side::Remote(c) => c.has_tools(&["tar", "gzip"]).await,
                    }
                }
            };
            let able = enough && tools(&src).await && tools(&dst).await;
            if wanted == Some(true) && !able {
                return bad_request("tar and gzip are needed on each machine for an archive");
            }
            able
        }
    };
    let job = Arc::new(Job {
        id: uuid::Uuid::new_v4().to_string(),
        owner: user.map(|u| u.id.clone()),
        name: target_name.clone(),
        path: target,
        moving,
        archive,
        total: if archive { 0 } else { total },
        files_total,
        bytes: AtomicU64::new(0),
        files_done: AtomicU64::new(0),
        cancel: AtomicBool::new(false),
        outcome: Mutex::new((Phase::Running, None, None)),
    });
    {
        let mut all = jobs().lock().unwrap();
        all.retain(|_, j| {
            j.outcome
                .lock()
                .unwrap()
                .2
                .is_none_or(|t| t.elapsed() < KEEP_FINISHED)
        });
        all.insert(job.id.clone(), job.clone());
    }
    let id = job.id.clone();
    tokio::spawn(async move {
        let result = if archive {
            run_archive(&job, &src, &src_path, &dst, &dst_dir, &target_name, replace).await
        } else {
            run(
                &job,
                &src,
                &src_path,
                &dst,
                &dst_dir,
                &target_name,
                &plan,
                replace,
            )
            .await
        };
        // The original goes only now, after every file of the copy has landed; a cancel or
        // a failure before this point leaves it where it was.
        let result = match result {
            Ok(()) if moving => remove_source(&src, &src_path).await.map_err(|e| {
                anyhow::anyhow!("copied, but the original could not be removed: {e:#}")
            }),
            other => other,
        };
        match result {
            Ok(()) => job.finish(Phase::Done, None),
            Err(_) if job.cancel.load(Ordering::Relaxed) => job.finish(Phase::Cancelled, None),
            Err(e) => job.finish(Phase::Failed, Some(format!("{e:#}"))),
        }
    });
    Json(json!({ "id": id })).into_response()
}

pub(crate) async fn list(user: Option<Extension<Arc<User>>>) -> Response {
    let owner = as_user(&user).map(|u| u.id.clone());
    let views: Vec<View> = jobs()
        .lock()
        .unwrap()
        .values()
        .filter(|j| j.owner == owner)
        .map(|j| j.view())
        .collect();
    Json(views).into_response()
}

pub(crate) async fn cancel(user: Option<Extension<Arc<User>>>, Path(id): Path<String>) -> Response {
    let owner = as_user(&user).map(|u| u.id.clone());
    match jobs().lock().unwrap().get(&id) {
        Some(job) if job.owner == owner => {
            job.cancel.store(true, Ordering::Relaxed);
            StatusCode::NO_CONTENT.into_response()
        }
        _ => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "no such transfer" })),
        )
            .into_response(),
    }
}

/// Copy the planned entries, in order: a directory before what it holds.
#[allow(clippy::too_many_arguments)]
async fn run(
    job: &Job,
    src: &Side,
    src_path: &str,
    dst: &Side,
    dst_dir: &str,
    target_name: &str,
    plan: &[Entry],
    replace: bool,
) -> Result<()> {
    let root = join_any(dst, dst_dir, target_name);
    for entry in plan {
        if job.cancel.load(Ordering::Relaxed) {
            anyhow::bail!("cancelled");
        }
        let from = if entry.rel.is_empty() {
            src_path.to_string()
        } else {
            join_any(src, src_path, &entry.rel)
        };
        let to = if entry.rel.is_empty() {
            root.clone()
        } else {
            join_any(dst, &root, &entry.rel)
        };
        if !within(&root, &to) {
            anyhow::bail!("{to} is outside {root}; nothing more was copied");
        }
        if entry.dir {
            ensure_dir(dst, &to).await?;
            continue;
        }
        copy_file(job, src, &from, dst, &to, replace).await?;
        job.files_done.fetch_add(1, Ordering::Relaxed);
    }
    Ok(())
}

async fn copy_file(
    job: &Job,
    src: &Side,
    from: &str,
    dst: &Side,
    to: &str,
    replace: bool,
) -> Result<()> {
    let mut reader: Box<dyn AsyncRead + Unpin + Send> = match src {
        Side::Local => Box::new(tokio::fs::File::open(from).await?),
        Side::Remote(c) => Box::new(c.open_read(from).await?.0),
    };
    let (dir, name) = split_any(dst, to);
    match dst {
        Side::Remote(c) => {
            let mut up = c.begin_upload(&dir, &name, replace).await?;
            let pumped = pump(job, &mut reader, &mut up.file).await;
            let pumped = match pumped {
                Ok(()) => up.file.shutdown().await.map_err(anyhow::Error::from),
                Err(e) => Err(e),
            };
            match pumped {
                Ok(()) => {
                    c.finish_upload(up).await?;
                }
                Err(e) => {
                    c.abort_upload(up).await;
                    return Err(e);
                }
            }
        }
        Side::Local => {
            let target = PathBuf::from(to);
            if !replace && tokio::fs::try_exists(&target).await.unwrap_or(false) {
                anyhow::bail!(sftp::SftpRefusal::Exists(to.to_string()));
            }
            let part = FsPath::new(&dir).join(format!(".{name}.rite-part"));
            let written = async {
                let mut out = tokio::fs::File::create(&part).await?;
                pump(job, &mut reader, &mut out).await?;
                out.sync_all().await?;
                tokio::fs::rename(&part, &target).await?;
                Ok::<(), anyhow::Error>(())
            }
            .await;
            if let Err(e) = written {
                let _ = tokio::fs::remove_file(&part).await;
                return Err(e);
            }
        }
    }
    Ok(())
}

/// Copy bytes in chunks, counting them, and stop when the transfer is cancelled.
async fn pump(
    job: &Job,
    reader: &mut (dyn AsyncRead + Unpin + Send),
    writer: &mut (impl AsyncWrite + Unpin),
) -> Result<()> {
    let mut buf = vec![0u8; 256 * 1024];
    loop {
        if job.cancel.load(Ordering::Relaxed) {
            anyhow::bail!("cancelled");
        }
        let n = reader.read(&mut buf).await?;
        if n == 0 {
            return Ok(());
        }
        writer.write_all(&buf[..n]).await?;
        job.bytes.fetch_add(n as u64, Ordering::Relaxed);
    }
}

/// Everything under `path` (the item itself first), with sizes, links skipped.
async fn walk(side: &Side, path: &str) -> Result<Vec<Entry>> {
    match side {
        Side::Local => {
            let path = PathBuf::from(path);
            tokio::task::spawn_blocking(move || {
                let mut out = Vec::new();
                walk_local(&path, &path, &mut out)?;
                Ok::<_, anyhow::Error>(out)
            })
            .await?
        }
        Side::Remote(c) => walk_remote(c.as_ref(), path).await,
    }
}

fn walk_local(root: &FsPath, at: &FsPath, out: &mut Vec<Entry>) -> Result<()> {
    let meta = std::fs::symlink_metadata(at)?;
    let rel = at
        .strip_prefix(root)
        .unwrap_or(at)
        .to_string_lossy()
        .into_owned();
    if meta.is_dir() {
        out.push(Entry {
            rel,
            dir: true,
            size: 0,
        });
        let mut children: Vec<_> = std::fs::read_dir(at)?.flatten().map(|e| e.path()).collect();
        children.sort();
        for child in children {
            walk_local(root, &child, out)?;
        }
    } else if meta.is_file() {
        out.push(Entry {
            rel,
            dir: false,
            size: meta.len(),
        });
    }
    // A link is neither followed nor copied: following one could leave the tree.
    Ok(())
}

/// What a walk needs from a machine: the listing of a directory.
pub(crate) trait Lister {
    async fn list(&self, path: &str) -> Result<sftp::Listing>;
}

impl Lister for SftpConnection {
    async fn list(&self, path: &str) -> Result<sftp::Listing> {
        SftpConnection::list(self, path).await
    }
}

/// The plan of a machine's item, depth first, a directory before what it holds. Each name
/// the machine lists must be one path component: a `../x` or an `a/b` refuses the whole
/// copy before a byte is written, since joined to the destination it would land outside it.
async fn walk_remote(c: &impl Lister, path: &str) -> Result<Vec<Entry>> {
    let (dir, name) = sftp::split(path).ok_or_else(|| anyhow::anyhow!("not a path: {path}"))?;
    let parent = c.list(dir).await?;
    let me = parent
        .entries
        .iter()
        .find(|e| e.name == name)
        .ok_or_else(|| anyhow::anyhow!("{path} is not there"))?;
    if me.kind != EntryKind::Dir {
        return Ok(vec![Entry {
            rel: String::new(),
            dir: false,
            size: me.size,
        }]);
    }
    let mut out = vec![Entry {
        rel: String::new(),
        dir: true,
        size: 0,
    }];
    // What is left to do, on a stack so `out` keeps the order a recursion would give.
    enum Todo {
        Out(Entry),
        List(String, String),
    }
    let mut stack = vec![Todo::List(path.to_string(), String::new())];
    while let Some(todo) = stack.pop() {
        let (at, rel) = match todo {
            Todo::Out(entry) => {
                out.push(entry);
                continue;
            }
            Todo::List(at, rel) => (at, rel),
        };
        let listing = c.list(&at).await?;
        let refuse = |bad: &str| {
            anyhow::anyhow!("{at} lists a name that is not one entry: {bad:?}; nothing was copied")
        };
        if let Some(bad) = listing.refused.first() {
            return Err(refuse(bad));
        }
        let mut children = Vec::new();
        for e in listing.entries {
            sftp::check_name(&e.name).map_err(|_| refuse(&e.name))?;
            let child_rel = if rel.is_empty() {
                e.name.clone()
            } else {
                format!("{rel}/{}", e.name)
            };
            match e.kind {
                EntryKind::Dir => {
                    children.push(Todo::Out(Entry {
                        rel: child_rel.clone(),
                        dir: true,
                        size: 0,
                    }));
                    children.push(Todo::List(sftp::join(&at, &e.name), child_rel));
                }
                EntryKind::File => children.push(Todo::Out(Entry {
                    rel: child_rel,
                    dir: false,
                    size: e.size,
                })),
                _ => {}
            }
        }
        stack.extend(children.into_iter().rev());
    }
    Ok(out)
}

/// Whether `path`, read lexically (`.` and `..` resolved, no filesystem asked), is `root` or
/// below it: the last check before anything is created or renamed where a copy lands.
fn within(root: &str, path: &str) -> bool {
    fn parts(p: &str) -> Option<Vec<&str>> {
        let mut out = Vec::new();
        for part in p.split('/') {
            match part {
                "" | "." => {}
                ".." => {
                    out.pop()?;
                }
                _ => out.push(part),
            }
        }
        Some(out)
    }
    match (parts(root), parts(path)) {
        (Some(root), Some(path)) => path.starts_with(&root),
        _ => false,
    }
}

/// A folder as one `.tar.gz` stream: packed where it is, unpacked where it goes, never
/// whole anywhere. It lands in a hidden folder beside its destination and is renamed into
/// place once complete, so a cancel or a failure leaves nothing under the name asked for.
/// Replacing merges into the folder that is there instead, as a copy does.
async fn run_archive(
    job: &Job,
    src: &Side,
    src_path: &str,
    dst: &Side,
    dst_dir: &str,
    target_name: &str,
    replace: bool,
) -> Result<()> {
    let (parent, name) = split_any(src, src_path);
    let staging = join_any(dst, dst_dir, &format!(".rite-part-{}", &job.id[..8]));
    let into = if replace {
        dst_dir.to_string()
    } else {
        staging.clone()
    };
    let q = sftp::shell_quote;
    let pack = format!("tar -czf - -C {} -- {}", q(&parent), q(&name));
    let unpack = format!("mkdir -p {0} && tar -xzf - -C {0}", q(&into));

    let streamed = async {
        match (src, dst) {
            (Side::Local, Side::Remote(d)) => {
                let mut sink = d.run(&unpack).await?;
                let (packed, packer) = pack_local(PathBuf::from(src_path), name.clone());
                let sent = pump_into_channel(job, packed, &mut sink).await;
                let packed = packer.await?;
                sent?;
                packed?;
                finish_channel(&mut sink, "tar on the destination").await
            }
            (Side::Remote(s), Side::Local) => {
                tokio::fs::create_dir_all(&into).await?;
                let mut source = s.run(&pack).await?;
                let (unpacked, unpacker) = unpack_local(PathBuf::from(&into));
                let read = pump_from_channel(job, &mut source, unpacked).await;
                let unpacked = unpacker.await?;
                read?;
                unpacked
            }
            (Side::Remote(s), Side::Remote(d)) => {
                let mut source = s.run(&pack).await?;
                let mut sink = d.run(&unpack).await?;
                pump_channel_to_channel(job, &mut source, &mut sink).await?;
                finish_channel(&mut sink, "tar on the destination").await
            }
            (Side::Local, Side::Local) => anyhow::bail!("an archive needs a machine on one side"),
        }
    }
    .await;

    let landed = match streamed {
        Ok(()) if !replace => {
            let unpacked = join_any(dst, &staging, &name);
            let target = join_any(dst, dst_dir, target_name);
            match dst {
                Side::Local => tokio::fs::rename(&unpacked, &target)
                    .await
                    .map_err(Into::into),
                Side::Remote(d) => d
                    .move_to(&unpacked, dst_dir, target_name, false)
                    .await
                    .map(|_| ()),
            }
        }
        other => other,
    };
    if !replace {
        let _ = remove_source(dst, &staging).await;
    }
    landed
}

/// This computer's folder as a `.tar.gz` stream, packed on a blocking thread as it is read.
fn pack_local(
    path: PathBuf,
    name: String,
) -> (tokio::io::DuplexStream, tokio::task::JoinHandle<Result<()>>) {
    let (reader, writer) = tokio::io::duplex(256 * 1024);
    let packer = tokio::task::spawn_blocking(move || {
        let out = tokio_util::io::SyncIoBridge::new(writer);
        let gz = flate2::write::GzEncoder::new(out, flate2::Compression::fast());
        let mut tar = tar::Builder::new(gz);
        // A link is kept a link, never followed out of the folder.
        tar.follow_symlinks(false);
        tar.append_dir_all(&name, &path)?;
        tar.into_inner()?.finish()?;
        Ok(())
    });
    (reader, packer)
}

/// A `.tar.gz` stream unpacked into `dir` on this computer as it arrives. `tar` refuses an
/// entry that would land outside `dir` (an absolute path, `..`), so an archive from a
/// machine cannot write elsewhere on this one.
fn unpack_local(dir: PathBuf) -> (tokio::io::DuplexStream, tokio::task::JoinHandle<Result<()>>) {
    let (reader, writer) = tokio::io::duplex(256 * 1024);
    let unpacker = tokio::task::spawn_blocking(move || {
        let input = tokio_util::io::SyncIoBridge::new(reader);
        let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(input));
        // Read, write and execute travel; setuid, setgid and sticky do not — a machine is
        // not trusted to make this computer run something as anyone in particular.
        tar.set_preserve_permissions(false);
        tar.set_unpack_xattrs(false);
        tar.set_overwrite(true);
        tar.unpack(&dir)?;
        Ok(())
    });
    (writer, unpacker)
}

use rite_core::sftp::{ChannelMsg, RemoteChannel};

/// Feed a stream to a command's standard input, counting it, then close the input.
async fn pump_into_channel(
    job: &Job,
    mut input: impl AsyncRead + Unpin,
    channel: &mut RemoteChannel,
) -> Result<()> {
    let mut buf = vec![0u8; 256 * 1024];
    loop {
        if job.cancel.load(Ordering::Relaxed) {
            let _ = channel.close().await;
            anyhow::bail!("cancelled");
        }
        let n = input.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        channel.data(&buf[..n]).await?;
        job.bytes.fetch_add(n as u64, Ordering::Relaxed);
    }
    channel.eof().await?;
    Ok(())
}

/// Read a command's standard output into `out`, counting it; fail when the command does.
async fn pump_from_channel(
    job: &Job,
    channel: &mut RemoteChannel,
    mut out: impl AsyncWrite + Unpin,
) -> Result<()> {
    let mut stderr = Vec::new();
    let mut status = None;
    while let Some(msg) = channel.wait().await {
        if job.cancel.load(Ordering::Relaxed) {
            let _ = channel.close().await;
            anyhow::bail!("cancelled");
        }
        match msg {
            ChannelMsg::Data { ref data } => {
                out.write_all(data).await?;
                job.bytes.fetch_add(data.len() as u64, Ordering::Relaxed);
            }
            ChannelMsg::ExtendedData { ref data, .. } => stderr.extend_from_slice(data),
            ChannelMsg::ExitStatus { exit_status } => status = Some(exit_status),
            ChannelMsg::Close => break,
            _ => {}
        }
    }
    out.shutdown().await?;
    check_status("tar on the source", status, &stderr)
}

/// One machine's `tar -c` straight into another's `tar -x`, through this server.
async fn pump_channel_to_channel(
    job: &Job,
    source: &mut RemoteChannel,
    sink: &mut RemoteChannel,
) -> Result<()> {
    let mut stderr = Vec::new();
    let mut status = None;
    while let Some(msg) = source.wait().await {
        if job.cancel.load(Ordering::Relaxed) {
            let _ = source.close().await;
            let _ = sink.close().await;
            anyhow::bail!("cancelled");
        }
        match msg {
            ChannelMsg::Data { ref data } => {
                sink.data(&data[..]).await?;
                job.bytes.fetch_add(data.len() as u64, Ordering::Relaxed);
            }
            ChannelMsg::ExtendedData { ref data, .. } => stderr.extend_from_slice(data),
            ChannelMsg::ExitStatus { exit_status } => status = Some(exit_status),
            ChannelMsg::Close => break,
            _ => {}
        }
    }
    sink.eof().await?;
    check_status("tar on the source", status, &stderr)
}

/// Wait for a command to end — `Close`, not `Eof`, carries the exit status after it.
async fn finish_channel(channel: &mut RemoteChannel, what: &str) -> Result<()> {
    let mut stderr = Vec::new();
    let mut status = None;
    while let Some(msg) = channel.wait().await {
        match msg {
            ChannelMsg::ExtendedData { ref data, .. } => stderr.extend_from_slice(data),
            ChannelMsg::ExitStatus { exit_status } => status = Some(exit_status),
            ChannelMsg::Close => break,
            _ => {}
        }
    }
    check_status(what, status, &stderr)
}

fn check_status(what: &str, status: Option<u32>, stderr: &[u8]) -> Result<()> {
    match status {
        Some(0) => Ok(()),
        other => anyhow::bail!(
            "{what} failed ({}): {}",
            other.map_or("no exit status".to_string(), |c| format!("exit {c}")),
            String::from_utf8_lossy(stderr).trim()
        ),
    }
}

/// Two sides on the same disk: this computer twice, or one machine through two sessions.
fn same_machine(a: &Side, b: &Side) -> bool {
    match (a, b) {
        (Side::Local, Side::Local) => true,
        (Side::Remote(x), Side::Remote(y)) => x.machine == y.machine,
        _ => false,
    }
}

/// What a move may take away: never `/` or the home directory, whatever is asked.
fn may_move(side: &Side, path: &str) -> std::result::Result<(), String> {
    let path = path.trim_end_matches('/');
    let home = match side {
        Side::Local => dirs::home_dir().map(|h| h.to_string_lossy().into_owned()),
        Side::Remote(c) => Some(c.home.clone()),
    };
    if path.is_empty() || home.as_deref().map(|h| h.trim_end_matches('/')) == Some(path) {
        return Err(format!(
            "refusing to move {}",
            if path.is_empty() { "/" } else { path }
        ));
    }
    Ok(())
}

async fn is_dir(side: &Side, path: &str) -> bool {
    match side {
        Side::Local => tokio::fs::metadata(path)
            .await
            .map(|m| m.is_dir())
            .unwrap_or(false),
        Side::Remote(c) => c.list(path).await.is_ok(),
    }
}

/// A move on one disk: `rename`. `Ok(false)` when this computer's paths are on two
/// filesystems, which a rename cannot cross.
async fn rename_on(side: &Side, from: &str, to: &str, replace: bool) -> Result<bool> {
    match side {
        Side::Local => {
            if !replace && tokio::fs::try_exists(to).await.unwrap_or(false) {
                anyhow::bail!(sftp::SftpRefusal::Exists(to.to_string()));
            }
            match tokio::fs::rename(from, to).await {
                Ok(()) => Ok(true),
                Err(e) if e.raw_os_error() == Some(18) => Ok(false), // EXDEV
                Err(e) => Err(e.into()),
            }
        }
        Side::Remote(c) => {
            let (dir, name) = split_any(side, to);
            c.move_to(from, &dir, &name, replace).await?;
            Ok(true)
        }
    }
}

/// The original of a completed move.
async fn remove_source(side: &Side, path: &str) -> Result<()> {
    match side {
        Side::Local => {
            if tokio::fs::symlink_metadata(path).await?.is_dir() {
                tokio::fs::remove_dir_all(path).await?;
            } else {
                tokio::fs::remove_file(path).await?;
            }
            Ok(())
        }
        Side::Remote(c) => c.remove(path, true).await,
    }
}

async fn exists(side: &Side, path: &str) -> bool {
    match side {
        Side::Local => tokio::fs::try_exists(path).await.unwrap_or(false),
        Side::Remote(c) => c.exists(path).await.unwrap_or(false),
    }
}

async fn ensure_dir(side: &Side, path: &str) -> Result<()> {
    match side {
        Side::Local => Ok(tokio::fs::create_dir_all(path).await?),
        Side::Remote(c) => c.ensure_dir(path).await,
    }
}

/// Join on either side: both speak `/`-separated absolute paths here.
fn join_any(_side: &Side, dir: &str, rel: &str) -> String {
    sftp::join(dir, rel)
}

fn split_any(_side: &Side, path: &str) -> (String, String) {
    sftp::split(path)
        .map(|(d, n)| (d.to_string(), n.to_string()))
        .unwrap_or_else(|| ("/".to_string(), path.to_string()))
}

fn base_name(path: &str) -> String {
    sftp::split(path)
        .map(|(_, n)| n.to_string())
        .unwrap_or_default()
}

/// `report.pdf` → `report (1).pdf`; `photos` → `photos (1)`; `.env` stays a dotfile.
pub(crate) fn numbered(name: &str, n: u32) -> String {
    match name.rfind('.') {
        Some(i) if i > 0 => format!("{} ({n}){}", &name[..i], &name[i..]),
        _ => format!("{name} ({n})"),
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    /// One entry of a hand-made archive: name, type, mode, link target, contents.
    type Raw<'a> = (&'a str, tar::EntryType, u32, Option<&'a str>, &'a [u8]);

    /// A `.tar.gz` written field by field: the builder refuses `..` and absolute names, and a
    /// hostile machine uses no builder.
    fn hostile(entries: &[Raw]) -> Vec<u8> {
        use std::io::Write;
        let mut raw = tar::Builder::new(Vec::new());
        for (name, kind, mode, link, body) in entries {
            let mut h = tar::Header::new_old();
            let field = &mut h.as_old_mut().name;
            field.fill(0);
            field[..name.len()].copy_from_slice(name.as_bytes());
            h.set_entry_type(*kind);
            h.set_mode(*mode);
            h.set_size(body.len() as u64);
            if let Some(target) = link {
                h.set_link_name(target).unwrap();
            }
            h.set_cksum();
            raw.append(&h, *body).unwrap();
        }
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        gz.write_all(&raw.into_inner().unwrap()).unwrap();
        gz.finish().unwrap()
    }

    /// Unpack into a fresh folder; whether `tar` refuses outright or skips is its business.
    async fn land(gz: &[u8]) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let (mut writer, unpacker) = unpack_local(dir.path().join("in"));
        std::fs::create_dir(dir.path().join("in")).unwrap();
        let _ = writer.write_all(gz).await;
        drop(writer);
        let _ = unpacker.await.unwrap();
        dir
    }

    const FILE: tar::EntryType = tar::EntryType::Regular;

    /// An archive from a hostile machine writes nowhere but where it lands: one archive per
    /// attack, each behind a harmless file that proves the unpacking ran at all.
    #[tokio::test]
    async fn a_hostile_archive_stays_in_its_folder() {
        let ok: Raw = ("ok.txt", FILE, 0o644, None, b"ok\n");

        let dir = land(&hostile(&[ok, ("../escape.txt", FILE, 0o644, None, b"x")])).await;
        assert!(
            dir.path().join("in/ok.txt").exists(),
            "the archive was unpacked"
        );
        assert!(
            !dir.path().join("escape.txt").exists(),
            "escaped through .."
        );

        let outside = tempfile::tempdir().unwrap();
        let abs = outside.path().join("absolute.txt");
        let dir = land(&hostile(&[
            ok,
            (abs.to_str().unwrap(), FILE, 0o644, None, b"x"),
        ]))
        .await;
        assert!(dir.path().join("in/ok.txt").exists());
        assert!(!abs.exists(), "wrote an absolute path");

        let target = outside.path().to_str().unwrap();
        let dir = land(&hostile(&[
            ok,
            ("link", tar::EntryType::Symlink, 0o777, Some(target), b""),
            ("link/through.txt", FILE, 0o644, None, b"x"),
        ]))
        .await;
        assert!(dir.path().join("in/ok.txt").exists());
        assert!(
            !outside.path().join("through.txt").exists(),
            "wrote through a planted link"
        );
    }

    /// Read, write and execute travel; setuid, setgid and sticky do not.
    #[cfg(unix)]
    #[tokio::test]
    async fn no_setuid_bit_survives_an_archive() {
        use std::os::unix::fs::PermissionsExt;
        let dir = land(&hostile(&[(
            "suid.bin",
            FILE,
            0o6755,
            None,
            b"#!/bin/sh\n",
        )]))
        .await;
        let mode = std::fs::metadata(dir.path().join("in/suid.bin"))
            .expect("suid.bin unpacked")
            .permissions()
            .mode();
        assert_eq!(mode & 0o7000, 0, "a setuid or setgid bit survived");
        assert_eq!(mode & 0o777, 0o755, "rwx still travel");
    }

    fn entry(name: &str, kind: EntryKind) -> sftp::RemoteEntry {
        sftp::RemoteEntry {
            name: name.to_string(),
            kind,
            size: 1,
            modified: None,
            permissions: None,
            target_is_dir: false,
        }
    }

    /// Listings by path, as a machine sends them, sorted the way `SftpConnection::list`
    /// sorts what a server sends.
    struct Fake(HashMap<&'static str, Vec<(&'static str, EntryKind)>>);

    impl Lister for Fake {
        async fn list(&self, path: &str) -> Result<sftp::Listing> {
            let raw = self
                .0
                .get(path)
                .ok_or_else(|| anyhow::anyhow!("no {path}"))?;
            let mut listing = sftp::Listing {
                path: path.to_string(),
                entries: Vec::new(),
                refused: Vec::new(),
            };
            for (name, kind) in raw {
                match sftp::listed(name) {
                    sftp::Listed::Skip => {}
                    sftp::Listed::Refuse => listing.refused.push(name.to_string()),
                    sftp::Listed::Keep => listing.entries.push(entry(name, *kind)),
                }
            }
            Ok(listing)
        }
    }

    fn machine(inside: Vec<(&'static str, EntryKind)>) -> Fake {
        let mut all = HashMap::new();
        all.insert("/srv", vec![("pkg", EntryKind::Dir)]);
        all.insert(
            "/srv/pkg",
            vec![
                (".", EntryKind::Dir),
                ("..", EntryKind::Dir),
                ("sub", EntryKind::Dir),
                ("a", EntryKind::File),
            ],
        );
        all.insert("/srv/pkg/sub", inside);
        Fake(all)
    }

    #[tokio::test]
    async fn a_remote_walk_lists_a_folder_before_what_it_holds() {
        let fake = machine(vec![("deep", EntryKind::File), ("leaf", EntryKind::Dir)]);
        let mut fake = fake;
        fake.0.insert("/srv/pkg/sub/leaf", vec![]);
        let plan = walk_remote(&fake, "/srv/pkg").await.unwrap();
        let rels: Vec<_> = plan.iter().map(|e| (e.rel.as_str(), e.dir)).collect();
        assert_eq!(
            rels,
            [
                ("", true),
                ("sub", true),
                ("sub/deep", false),
                ("sub/leaf", true),
                ("a", false)
            ]
        );
    }

    /// A machine that lists `../x` or `a/b` as an entry gets no copy at all: joined to the
    /// destination, each would write outside it.
    #[tokio::test]
    async fn a_listed_name_that_climbs_out_refuses_the_whole_copy() {
        for bad in ["../x", "../../.bashrc", "a/b", "/etc/cron.d/x"] {
            let fake = machine(vec![("fine", EntryKind::File), (bad, EntryKind::File)]);
            let err = walk_remote(&fake, "/srv/pkg").await.err();
            let err = format!("{:#}", err.unwrap_or_else(|| panic!("{bad:?} was planned")));
            assert!(err.contains(bad), "{err}");
        }
        // `..` listed as a directory is every listing's own, skipped and never descended.
        let plan = walk_remote(&machine(vec![("..", EntryKind::Dir)]), "/srv/pkg")
            .await
            .unwrap();
        assert_eq!(plan.len(), 3);
    }

    /// The same names from a listing that let them through: the walk checks each one.
    #[tokio::test]
    async fn a_walk_checks_each_name_even_from_a_listing_that_kept_it() {
        struct Lax(&'static str);
        impl Lister for Lax {
            async fn list(&self, path: &str) -> Result<sftp::Listing> {
                let entries = match path {
                    "/srv" => vec![entry("pkg", EntryKind::Dir)],
                    _ => vec![entry(self.0, EntryKind::File)],
                };
                Ok(sftp::Listing {
                    path: path.to_string(),
                    entries,
                    refused: Vec::new(),
                })
            }
        }
        assert!(walk_remote(&Lax("ok"), "/srv/pkg").await.is_ok());
        for bad in ["../x", "..", "a/b"] {
            assert!(walk_remote(&Lax(bad), "/srv/pkg").await.is_err(), "{bad:?}");
        }
    }

    /// The last guard, for a plan that got past the walk: nothing lands outside the root.
    #[tokio::test]
    async fn a_planned_entry_outside_the_root_is_not_written() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("src");
        std::fs::create_dir_all(src.join("pkg/x")).unwrap();
        std::fs::write(src.join("payload"), b"x").unwrap();
        std::fs::create_dir_all(dir.path().join("dst")).unwrap();
        let job = Job {
            id: "test".into(),
            owner: None,
            name: "pkg".into(),
            path: String::new(),
            moving: false,
            archive: false,
            total: 0,
            files_total: 0,
            bytes: AtomicU64::new(0),
            files_done: AtomicU64::new(0),
            cancel: AtomicBool::new(false),
            outcome: Mutex::new((Phase::Running, None, None)),
        };
        let plan = [
            Entry {
                rel: String::new(),
                dir: true,
                size: 0,
            },
            Entry {
                rel: "../../payload".into(),
                dir: false,
                size: 1,
            },
        ];
        let at = |p: &std::path::Path| p.to_str().unwrap().to_string();
        let result = run(
            &job,
            &Side::Local,
            &at(&src.join("pkg/x")),
            &Side::Local,
            &at(&dir.path().join("dst")),
            "pkg",
            &plan,
            false,
        )
        .await;
        assert!(result.is_err());
        assert!(
            !dir.path().join("payload").exists(),
            "wrote outside the root"
        );
    }

    #[test]
    fn a_landing_path_stays_under_its_root() {
        let root = "/home/u/Downloads/pkg";
        assert!(within(root, root));
        assert!(within(root, "/home/u/Downloads/pkg/sub/f"));
        assert!(within(
            "/home/u/Downloads/pkg/",
            "/home/u/Downloads/pkg/./f"
        ));
        assert!(!within(root, "/home/u/Downloads/pkg/../../.bashrc"));
        assert!(!within(root, "/home/u/Downloads/pkg/sub/../../x"));
        assert!(!within(root, "/home/u/Downloads/pkgx"));
        assert!(!within(root, "/../../../etc"));
        assert!(!within("/a", "/"));
    }

    #[test]
    fn a_kept_copy_takes_a_number_before_the_extension() {
        assert_eq!(numbered("report.pdf", 1), "report (1).pdf");
        assert_eq!(numbered("archive.tar.gz", 2), "archive.tar (2).gz");
        assert_eq!(numbered("photos", 1), "photos (1)");
        assert_eq!(numbered(".env", 1), ".env (1)");
    }

    #[test]
    fn a_local_walk_lists_a_folder_before_what_it_holds_and_skips_links() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("pkg");
        std::fs::create_dir_all(root.join("bin")).unwrap();
        std::fs::write(root.join("bin/tool"), b"12345").unwrap();
        std::fs::write(root.join("README"), b"abc").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink("/etc", root.join("escape")).unwrap();
        let mut out = Vec::new();
        walk_local(&root, &root, &mut out).unwrap();
        let rels: Vec<_> = out
            .iter()
            .map(|e| (e.rel.as_str(), e.dir, e.size))
            .collect();
        assert_eq!(
            rels,
            [
                ("", true, 0),
                ("README", false, 3),
                ("bin", true, 0),
                ("bin/tool", false, 5)
            ]
        );
    }
}
