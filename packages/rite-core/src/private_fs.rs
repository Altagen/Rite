//! Files and directories for one person's eyes: the vault, its lock and journal, the desktop's
//! data directory and the files beside it.
//!
//! The vault is encrypted, but its table of known hosts, its settings and its row counts are
//! not, and a umask of 022 left them readable to every account on the machine. Unix only: the
//! modes mean nothing elsewhere, and these are no-ops there.

use std::io;
use std::path::Path;

/// What a private file may allow: read and write, by its owner.
pub const FILE: u32 = 0o600;
/// What a private directory may allow: everything, by its owner.
pub const DIR: u32 = 0o700;

/// Narrow `path` to `mode` when it allows more; never widens. A missing path is no error.
pub fn narrow(path: &Path, mode: u32) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let meta = match std::fs::symlink_metadata(path) {
            Ok(m) => m,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e),
        };
        // A link is left alone: its own mode means nothing, and following it could narrow
        // a file that is not ours to change.
        if meta.file_type().is_symlink() {
            return Ok(());
        }
        let current = meta.permissions().mode() & 0o7777;
        if current & !mode != 0 {
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(current & mode))?;
        }
    }
    #[cfg(not(unix))]
    let _ = (path, mode);
    Ok(())
}

/// Create `dir` and its missing parents, each new one 0700, and narrow `dir` itself.
pub fn create_dir(dir: &Path) -> io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(DIR);
    }
    builder.create(dir)?;
    narrow(dir, DIR)
}

/// Create `path` empty and 0600 if it does not exist; narrow it if it does.
pub fn touch(path: &Path) -> io::Result<()> {
    let mut options = std::fs::OpenOptions::new();
    options.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(FILE);
    }
    options.open(path)?;
    narrow(path, FILE)
}

/// Write `contents` to `path`, which is created 0600 and narrowed if it was broader.
pub fn write(path: &Path, contents: impl AsRef<[u8]>) -> io::Result<()> {
    touch(path)?;
    std::fs::write(path, contents)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn mode(path: &Path) -> u32 {
        std::fs::metadata(path).unwrap().permissions().mode() & 0o7777
    }

    #[test]
    fn a_private_file_is_created_0600_and_an_open_one_narrowed() {
        let dir = tempfile::tempdir().unwrap();
        let fresh = dir.path().join("fresh.json");
        write(&fresh, b"{}").unwrap();
        assert_eq!(mode(&fresh), 0o600);
        assert_eq!(std::fs::read(&fresh).unwrap(), b"{}");

        let open = dir.path().join("open.json");
        std::fs::write(&open, b"x").unwrap();
        std::fs::set_permissions(&open, std::fs::Permissions::from_mode(0o664)).unwrap();
        write(&open, b"y").unwrap();
        assert_eq!(mode(&open), 0o600);

        // Narrower stays narrower: nothing here widens.
        let tight = dir.path().join("tight");
        std::fs::write(&tight, b"").unwrap();
        std::fs::set_permissions(&tight, std::fs::Permissions::from_mode(0o400)).unwrap();
        narrow(&tight, FILE).unwrap();
        assert_eq!(mode(&tight), 0o400);
    }

    #[test]
    fn a_private_dir_is_created_0700_and_an_open_one_narrowed() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("a/rite");
        create_dir(&dir).unwrap();
        assert_eq!(mode(&dir), 0o700);
        assert_eq!(mode(&root.path().join("a")), 0o700, "a new parent too");

        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        create_dir(&dir).unwrap();
        assert_eq!(mode(&dir), 0o700);
    }

    #[test]
    fn a_link_and_a_missing_path_are_left_alone() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("target");
        std::fs::write(&target, b"").unwrap();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o644)).unwrap();
        let link = root.path().join("link");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        narrow(&link, FILE).unwrap();
        assert_eq!(mode(&target), 0o644);
        narrow(&root.path().join("missing"), FILE).unwrap();
    }
}
