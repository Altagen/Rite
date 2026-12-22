//! SFTP: a file session on the same authenticated connection a terminal uses (ADR 0034).
//!
//! Opening one goes through `establish_authenticated_handle`, so keys, passwords, the
//! agent, keyboard-interactive, jump hosts and host-key verification are the terminal's,
//! unchanged. What differs is the channel: it requests the `sftp` subsystem instead of a
//! shell, and hands the stream to `russh-sftp`.
//!
//! Bytes are never held whole here (ADR 0034 §4): a download is a [`File`] the caller
//! streams from, an upload is a [`PendingUpload`] the caller streams into. An upload is
//! written under a temporary name in the target directory and renamed into place only
//! once complete, so a cancelled or failed one never leaves a partial file under the name
//! the user asked for (§8).

use std::fmt;
use std::sync::Arc;

use anyhow::{Context, Result};
use russh::client;
use russh_sftp::client::SftpSession;
pub use russh_sftp::client::fs::File;
use serde::Serialize;
use sqlx::SqlitePool;
use uuid::Uuid;

use crate::connection::{AuthMethod, Connection};
use crate::events::{SharedEvents, SharedInteractive};
use crate::terminal::{HostKeyTrust, SshClientHandler, establish_authenticated_handle};

/// A command running on a machine, its input and output a stream ([`SftpConnection::run`]).
pub type RemoteChannel = russh::Channel<client::Msg>;
pub use russh::ChannelMsg;

/// A refusal the caller should report as such, rather than as a failure of the session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SftpRefusal {
    /// The target already exists and overwriting was not asked for.
    Exists(String),
    /// A name or path that cannot be used as given (a `/` in a file name, `..`, empty).
    BadName(String),
    /// Something this module will not do whatever is asked: deleting `/` recursively.
    Forbidden(String),
    /// A directory that still holds something, removed without `recursive`.
    NotEmpty(String),
}

impl fmt::Display for SftpRefusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Exists(p) => write!(f, "{p} already exists"),
            Self::BadName(n) => write!(f, "not a usable name: {n:?}"),
            Self::Forbidden(why) => write!(f, "{why}"),
            Self::NotEmpty(p) => write!(f, "{p} is not empty"),
        }
    }
}

impl std::error::Error for SftpRefusal {}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum EntryKind {
    Dir,
    File,
    Symlink,
    Other,
}

/// One line of a directory listing.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteEntry {
    pub name: String,
    pub kind: EntryKind,
    /// Bytes; 0 for a directory or when the server does not say.
    pub size: u64,
    /// Seconds since the epoch, when the server says.
    pub modified: Option<u64>,
    /// The mode bits, when the server says (e.g. `0o100644`).
    pub permissions: Option<u32>,
    /// For a symlink: whether what it points to is a directory, so it can be entered.
    pub target_is_dir: bool,
}

/// A directory, by its canonical path, and what it holds — directories first, then
/// files, each by name.
#[derive(Debug, Clone, Serialize)]
pub struct Listing {
    pub path: String,
    pub entries: Vec<RemoteEntry>,
    /// Names the server listed that cannot be one entry of a directory (`../x`, `a/b`):
    /// left out of `entries`, kept here so a copy of the directory can refuse to start.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub refused: Vec<String>,
}

/// An upload in progress: the caller writes into `file`, then calls
/// [`SftpConnection::finish_upload`] or [`SftpConnection::abort_upload`].
pub struct PendingUpload {
    pub file: File,
    part: String,
    target: String,
    overwrite: bool,
}

impl PendingUpload {
    /// Where the file will be once finished.
    pub fn target(&self) -> &str {
        &self.target
    }
}

/// An open SFTP session. Its methods take `&self`, so it is shared behind an `Arc` and
/// used by several requests at once.
pub struct SftpConnection {
    pub id: String,
    /// The directory the server starts in (`realpath .`), usually the user's home.
    pub home: String,
    /// Which machine this is: `user@host:port`, after the jump hosts it goes through. Two
    /// sessions with the same one see the same disk, so a move between them is a rename.
    pub machine: String,
    sftp: SftpSession,
    // Held so the connection, and every hop of a jump chain, stays up while the session
    // does. Dropping them closes it.
    handle: client::Handle<SshClientHandler>,
    _jumps: Vec<client::Handle<SshClientHandler>>,
}

impl SftpConnection {
    #[allow(clippy::too_many_arguments)]
    pub async fn connect(
        connection: &Connection,
        auth_method: &AuthMethod,
        events: SharedEvents,
        db_pool: Arc<SqlitePool>,
        trust: HostKeyTrust,
        interactive: Option<SharedInteractive>,
        jumps: &[(Connection, AuthMethod)],
    ) -> Result<Self> {
        let (handle, jump_handles) = establish_authenticated_handle(
            connection,
            auth_method,
            events,
            db_pool,
            None,
            trust,
            interactive.as_ref(),
            jumps,
        )
        .await?;
        let channel = handle.channel_open_session().await?;
        channel
            .request_subsystem(true, "sftp")
            .await
            .context("the server did not start its sftp subsystem")?;
        let sftp = SftpSession::new(channel.into_stream())
            .await
            .context("the SFTP handshake failed")?;
        let home = sftp
            .canonicalize(".")
            .await
            .map(|s| s.to_string())
            .unwrap_or_else(|_| "/".to_string());
        let machine = jumps
            .iter()
            .map(|(c, _)| c)
            .chain(std::iter::once(connection))
            .map(|c| format!("{}@{}:{}", c.username, c.hostname, c.port))
            .collect::<Vec<_>>()
            .join(" > ");
        Ok(Self {
            id: Uuid::new_v4().to_string(),
            home,
            machine,
            sftp,
            handle,
            _jumps: jump_handles,
        })
    }

    /// The directory at `path` (relative paths resolve against the start directory).
    pub async fn list(&self, path: &str) -> Result<Listing> {
        let path = self.canonical(path).await?;
        let mut entries = Vec::new();
        let mut refused = Vec::new();
        for entry in self.sftp.read_dir(path.as_str()).await? {
            let name = entry.file_name().to_string();
            match listed(&name) {
                Listed::Keep => {}
                Listed::Skip => continue,
                Listed::Refuse => {
                    refused.push(name);
                    continue;
                }
            }
            let meta = entry.metadata();
            let file_type = entry.file_type();
            let kind = if file_type.is_dir() {
                EntryKind::Dir
            } else if file_type.is_symlink() {
                EntryKind::Symlink
            } else if file_type.is_file() {
                EntryKind::File
            } else {
                EntryKind::Other
            };
            // A link's own attributes say nothing about its target; one stat, only for
            // links, so a link to a directory can be entered like one.
            let target_is_dir = kind == EntryKind::Symlink
                && self
                    .sftp
                    .metadata(join(&path, &name))
                    .await
                    .is_ok_and(|m| m.is_dir());
            entries.push(RemoteEntry {
                name,
                kind,
                size: if kind == EntryKind::Dir {
                    0
                } else {
                    meta.len()
                },
                modified: meta.mtime.map(u64::from),
                permissions: meta.permissions,
                target_is_dir,
            });
        }
        sort_entries(&mut entries);
        Ok(Listing {
            path,
            entries,
            refused,
        })
    }

    /// Open a file for reading, with its size when the server gives one.
    pub async fn open_read(&self, path: &str) -> Result<(File, Option<u64>)> {
        let meta = self.sftp.metadata(path).await?;
        if meta.is_dir() {
            anyhow::bail!(SftpRefusal::BadName(format!("{path} is a directory")));
        }
        let file = self.sftp.open(path).await?;
        Ok((file, meta.size))
    }

    /// Start an upload of `name` into the directory `dir`.
    pub async fn begin_upload(
        &self,
        dir: &str,
        name: &str,
        overwrite: bool,
    ) -> Result<PendingUpload> {
        check_name(name)?;
        let dir = self.canonical(dir).await?;
        let target = join(&dir, name);
        if !overwrite && self.sftp.try_exists(target.as_str()).await? {
            anyhow::bail!(SftpRefusal::Exists(target));
        }
        let part = part_name(&dir, name);
        let file = self.sftp.create(part.as_str()).await?;
        Ok(PendingUpload {
            file,
            part,
            target,
            overwrite,
        })
    }

    /// Move a completed upload into place.
    pub async fn finish_upload(&self, upload: PendingUpload) -> Result<String> {
        let PendingUpload {
            file,
            part,
            target,
            overwrite,
        } = upload;
        // Closing flushes the server's handle before the rename.
        file.sync_all().await.ok();
        drop(file);
        let moved = async {
            if overwrite {
                // SFTP v3's rename refuses an existing target; OpenSSH's posix-rename
                // replaces it in one step. Without the extension: remove, then rename.
                if self
                    .sftp
                    .posix_rename(part.as_str(), target.as_str())
                    .await
                    .unwrap_or(false)
                {
                    return Ok(());
                }
                if self.sftp.try_exists(target.as_str()).await? {
                    self.sftp.remove_file(target.as_str()).await?;
                }
            } else if self.sftp.try_exists(target.as_str()).await? {
                // It appeared while the upload ran.
                anyhow::bail!(SftpRefusal::Exists(target.clone()));
            }
            self.sftp.rename(part.as_str(), target.as_str()).await?;
            Ok(())
        }
        .await;
        if let Err(e) = moved {
            let _ = self.sftp.remove_file(part.as_str()).await;
            return Err(e);
        }
        Ok(target)
    }

    /// Give up an upload: its temporary file goes, the target is untouched.
    pub async fn abort_upload(&self, upload: PendingUpload) {
        let PendingUpload { file, part, .. } = upload;
        drop(file);
        let _ = self.sftp.remove_file(part.as_str()).await;
    }

    pub async fn mkdir(&self, dir: &str, name: &str) -> Result<String> {
        check_name(name)?;
        let dir = self.canonical(dir).await?;
        let target = join(&dir, name);
        if self.sftp.try_exists(target.as_str()).await? {
            anyhow::bail!(SftpRefusal::Exists(target));
        }
        self.sftp.create_dir(target.as_str()).await?;
        Ok(target)
    }

    /// Whether anything is at `path`.
    pub async fn exists(&self, path: &str) -> Result<bool> {
        Ok(self.sftp.try_exists(path).await?)
    }

    /// Make the directory at `path` unless it is already there — a copy merging into an
    /// existing folder goes through this.
    pub async fn ensure_dir(&self, path: &str) -> Result<()> {
        match self.sftp.metadata(path).await {
            Ok(m) if m.is_dir() => Ok(()),
            Ok(_) => anyhow::bail!(SftpRefusal::Exists(path.to_string())),
            Err(_) => Ok(self.sftp.create_dir(path).await?),
        }
    }

    /// Rename `path` to `new_name` in the same directory.
    pub async fn rename(&self, path: &str, new_name: &str) -> Result<String> {
        check_name(new_name)?;
        let (dir, _) = split(path).ok_or_else(|| SftpRefusal::BadName(path.to_string()))?;
        let target = join(dir, new_name);
        if self.sftp.try_exists(target.as_str()).await? {
            anyhow::bail!(SftpRefusal::Exists(target));
        }
        self.sftp.rename(path, target.as_str()).await?;
        Ok(target)
    }

    /// Set the permission bits of `path` (the low 12: `0o755`, `0o644`…).
    pub async fn chmod(&self, path: &str, mode: u32) -> Result<()> {
        let mut attrs = russh_sftp::protocol::FileAttributes::empty();
        attrs.permissions = Some(mode & 0o7777);
        self.sftp.set_metadata(path, attrs).await?;
        Ok(())
    }

    /// Make an empty file named `name` in `dir`; a taken name is refused.
    pub async fn touch(&self, dir: &str, name: &str) -> Result<String> {
        check_name(name)?;
        let target = join(dir, name);
        if self.sftp.try_exists(target.as_str()).await? {
            anyhow::bail!(SftpRefusal::Exists(target));
        }
        let mut file = self.sftp.create(target.as_str()).await?;
        tokio::io::AsyncWriteExt::shutdown(&mut file).await?;
        Ok(target)
    }

    /// Move `path` to `dir/name` on this machine: a rename, so nothing is copied. A taken
    /// name is refused unless `replace`, which overwrites a file (never a folder).
    pub async fn move_to(
        &self,
        path: &str,
        dir: &str,
        name: &str,
        replace: bool,
    ) -> Result<String> {
        check_name(name)?;
        let target = join(dir, name);
        if target == path {
            return Ok(target);
        }
        if self.sftp.try_exists(target.as_str()).await? {
            if !replace {
                anyhow::bail!(SftpRefusal::Exists(target));
            }
            if self.sftp.metadata(target.as_str()).await?.is_dir() {
                anyhow::bail!(SftpRefusal::Exists(target));
            }
            // SFTP v3's rename refuses an existing target; OpenSSH's posix-rename replaces it.
            if self
                .sftp
                .posix_rename(path, target.as_str())
                .await
                .unwrap_or(false)
            {
                return Ok(target);
            }
            self.sftp.remove_file(target.as_str()).await?;
        }
        self.sftp.rename(path, target.as_str()).await?;
        Ok(target)
    }

    /// Start `command` on this machine, over the session's own connection: the archive path
    /// streams a `tar` through its channel. The caller reads and writes the channel.
    pub async fn run(&self, command: &str) -> Result<russh::Channel<client::Msg>> {
        let channel = self.handle.channel_open_session().await?;
        channel.exec(true, command).await?;
        Ok(channel)
    }

    /// Whether every one of `tools` is on this machine's `PATH`.
    pub async fn has_tools(&self, tools: &[&str]) -> bool {
        let probe = tools
            .iter()
            .map(|t| format!("command -v {} >/dev/null", shell_quote(t)))
            .collect::<Vec<_>>()
            .join(" && ");
        let Ok(mut channel) = self.run(&probe).await else {
            return false;
        };
        let mut status = None;
        while let Some(msg) = channel.wait().await {
            match msg {
                russh::ChannelMsg::ExitStatus { exit_status } => status = Some(exit_status),
                russh::ChannelMsg::Close => break,
                _ => {}
            }
        }
        status == Some(0)
    }

    /// Delete a file, a link, or a directory — with what it holds when `recursive`.
    pub async fn remove(&self, path: &str, recursive: bool) -> Result<()> {
        let path = path.trim_end_matches('/');
        if path.is_empty() || path == "." || path == ".." {
            anyhow::bail!(SftpRefusal::Forbidden(format!(
                "refusing to delete {path:?}: name a directory by its path"
            )));
        }
        let meta = self.sftp.symlink_metadata(path).await?;
        if !meta.is_dir() {
            self.sftp.remove_file(path).await?;
            return Ok(());
        }
        if recursive {
            let canonical = self.canonical(path).await?;
            if canonical == "/" || canonical == self.home {
                anyhow::bail!(SftpRefusal::Forbidden(format!(
                    "refusing to delete {canonical} with everything in it"
                )));
            }
            Box::pin(self.remove_tree(&canonical)).await?;
            return Ok(());
        }
        // SFTP answers a non-empty directory with a generic failure; say what it is.
        let holds_something = self
            .sftp
            .read_dir(path)
            .await?
            .any(|e| !matches!(e.file_name().to_string().as_str(), "." | ".."));
        if holds_something {
            anyhow::bail!(SftpRefusal::NotEmpty(path.to_string()));
        }
        self.sftp.remove_dir(path).await?;
        Ok(())
    }

    async fn remove_tree(&self, dir: &str) -> Result<()> {
        for entry in self.sftp.read_dir(dir).await? {
            let name = entry.file_name().to_string();
            if name == "." || name == ".." {
                continue;
            }
            let child = join(dir, &name);
            // A link is removed, never followed: following it would delete elsewhere.
            if entry.file_type().is_dir() {
                Box::pin(self.remove_tree(&child)).await?;
            } else {
                self.sftp.remove_file(child.as_str()).await?;
            }
        }
        self.sftp.remove_dir(dir).await?;
        Ok(())
    }

    pub async fn close(&self) {
        let _ = self.sftp.close().await;
    }

    async fn canonical(&self, path: &str) -> Result<String> {
        let path = if path.is_empty() { "." } else { path };
        Ok(self.sftp.canonicalize(path).await?.to_string())
    }
}

/// What a failed SFTP call means for the person who asked, so a server can answer with
/// the right status without knowing `russh-sftp`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailureKind {
    NotFound,
    Denied,
    Exists,
    BadRequest,
    Other,
}

pub fn classify(err: &anyhow::Error) -> FailureKind {
    use russh_sftp::client::error::Error as SftpError;
    use russh_sftp::protocol::StatusCode;
    for cause in err.chain() {
        if let Some(refusal) = cause.downcast_ref::<SftpRefusal>() {
            return match refusal {
                SftpRefusal::Exists(_) | SftpRefusal::NotEmpty(_) => FailureKind::Exists,
                SftpRefusal::BadName(_) | SftpRefusal::Forbidden(_) => FailureKind::BadRequest,
            };
        }
        if let Some(SftpError::Status(status)) = cause.downcast_ref::<SftpError>() {
            match status.status_code {
                StatusCode::NoSuchFile => return FailureKind::NotFound,
                StatusCode::PermissionDenied => return FailureKind::Denied,
                _ => {}
            }
        }
    }
    FailureKind::Other
}

/// A single path component a user may give: not empty, not `.` or `..`, no `/` or NUL.
pub fn check_name(name: &str) -> std::result::Result<(), SftpRefusal> {
    if name.is_empty() || name == "." || name == ".." || name.contains('/') || name.contains('\0') {
        return Err(SftpRefusal::BadName(name.to_string()));
    }
    Ok(())
}

/// What a listing does with a name a server sent.
#[derive(Debug, PartialEq, Eq)]
pub enum Listed {
    Keep,
    /// `.` and `..`: every directory has them, none is an entry.
    Skip,
    /// Not one path component (`../x`, `a/b`, a NUL): no filesystem holds such a name, so
    /// the server is broken or hostile, and a copy built on it would write elsewhere.
    Refuse,
}

pub fn listed(name: &str) -> Listed {
    if name == "." || name == ".." {
        Listed::Skip
    } else if check_name(name).is_err() {
        Listed::Refuse
    } else {
        Listed::Keep
    }
}

/// `dir` + `/` + `name`, without doubling the slash at the root.
pub fn join(dir: &str, name: &str) -> String {
    if dir.ends_with('/') {
        format!("{dir}{name}")
    } else {
        format!("{dir}/{name}")
    }
}

/// The parent directory and the last component, or `None` for the root or an empty path.
pub fn split(path: &str) -> Option<(&str, &str)> {
    let path = path.trim_end_matches('/');
    let (dir, name) = path.rsplit_once('/')?;
    if name.is_empty() {
        return None;
    }
    Some((if dir.is_empty() { "/" } else { dir }, name))
}

/// The temporary name an upload is written under: hidden, in the target directory (so
/// the final rename stays on one filesystem), and recognisable as Rite's.
pub fn part_name(dir: &str, name: &str) -> String {
    join(dir, &format!(".{name}.rite-part"))
}

/// Directories first, then everything else, each by name ignoring case.
pub fn sort_entries(entries: &mut [RemoteEntry]) {
    entries.sort_by(|a, b| {
        let dir = |e: &RemoteEntry| e.kind == EntryKind::Dir || e.target_is_dir;
        dir(b)
            .cmp(&dir(a))
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
            .then_with(|| a.name.cmp(&b.name))
    });
}

/// One argument for a POSIX shell: single-quoted, a `'` inside written `'\''`.
pub fn shell_quote(arg: &str) -> String {
    format!("'{}'", arg.replace('\'', "'\\''"))
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_shell_argument_survives_quotes_spaces_and_dollars() {
        assert_eq!(shell_quote("plain"), "'plain'");
        assert_eq!(shell_quote("it's $HOME"), "'it'\\''s $HOME'");
        assert_eq!(shell_quote("a b; rm -rf /"), "'a b; rm -rf /'");
    }

    use super::*;

    #[test]
    fn a_name_is_one_path_component() {
        for ok in ["file.txt", ".hidden", "with space", "dots..in..name"] {
            assert!(check_name(ok).is_ok(), "{ok}");
        }
        for bad in ["", ".", "..", "a/b", "/abs", "nul\0byte"] {
            assert!(check_name(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn a_listed_name_that_is_not_one_component_is_refused() {
        assert_eq!(listed("."), Listed::Skip);
        assert_eq!(listed(".."), Listed::Skip);
        for keep in ["file.txt", ".bashrc", "..hidden", "a\\b"] {
            assert_eq!(listed(keep), Listed::Keep, "{keep:?}");
        }
        for bad in [
            "../x",
            "../../.bashrc",
            "a/b",
            "/etc/passwd",
            "",
            "nul\0byte",
        ] {
            assert_eq!(listed(bad), Listed::Refuse, "{bad:?}");
        }
    }

    #[test]
    fn join_and_split_agree_at_the_root_and_below() {
        assert_eq!(join("/", "etc"), "/etc");
        assert_eq!(join("/home/u", "f"), "/home/u/f");
        assert_eq!(join("/home/u/", "f"), "/home/u/f");
        assert_eq!(split("/etc"), Some(("/", "etc")));
        assert_eq!(split("/home/u/f"), Some(("/home/u", "f")));
        assert_eq!(split("/home/u/"), Some(("/home", "u")));
        assert_eq!(split("/"), None);
        assert_eq!(split(""), None);
    }

    #[test]
    fn an_upload_part_is_hidden_beside_its_target() {
        assert_eq!(
            part_name("/srv", "app.tar.gz"),
            "/srv/.app.tar.gz.rite-part"
        );
        assert_eq!(part_name("/", "x"), "/.x.rite-part");
    }

    #[test]
    fn directories_come_first_then_names_ignoring_case() {
        let e = |name: &str, kind, target_is_dir| RemoteEntry {
            name: name.into(),
            kind,
            size: 0,
            modified: None,
            permissions: None,
            target_is_dir,
        };
        let mut entries = vec![
            e("b.txt", EntryKind::File, false),
            e("Zeta", EntryKind::Dir, false),
            e("A.txt", EntryKind::File, false),
            e("link-to-dir", EntryKind::Symlink, true),
            e("alpha", EntryKind::Dir, false),
        ];
        sort_entries(&mut entries);
        let names: Vec<_> = entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, ["alpha", "link-to-dir", "Zeta", "A.txt", "b.txt"]);
    }
}
