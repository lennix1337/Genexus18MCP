//! Crate-internal atomic file staging and publication helper.
//!
//! Writes contents to a unique sibling temporary file (`<name>.tmp.<pid>.<seq>`) created with
//! `create_new(true)`, calls `sync_all()`, closes the handle before renaming or removing (required
//! on Windows), and removes the temporary file if any step fails.

use std::ffi::OsStr;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(0);

/// A temporary sibling file whose contents have been written, synced to disk, and closed,
/// ready to be atomically renamed over its destination path.
///
/// Dropping a `StagedFile` without calling [`StagedFile::publish`] removes the temporary file.
pub(crate) struct StagedFile {
    temp_path: PathBuf,
    target_path: PathBuf,
    cleanup: bool,
}

impl StagedFile {
    /// Atomically renames the staged temporary file over its destination path.
    /// Removes the temporary file if the rename fails.
    pub(crate) fn publish(mut self) -> io::Result<()> {
        let result = fs::rename(&self.temp_path, &self.target_path);
        if result.is_err() {
            let _ = fs::remove_file(&self.temp_path);
        }
        self.cleanup = false;
        result
    }
}

impl Drop for StagedFile {
    fn drop(&mut self) {
        if self.cleanup {
            let _ = fs::remove_file(&self.temp_path);
        }
    }
}

/// Stages a sibling temporary file beside `path` by invoking `write_contents`, calling
/// `sync_all()`, and closing the file handle. Removes the temporary file on any error.
pub(crate) fn stage_with(
    path: &Path,
    write_contents: impl FnOnce(&mut File) -> io::Result<()>,
) -> io::Result<StagedFile> {
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let file_name = path.file_name().ok_or_else(|| {
        io::Error::new(io::ErrorKind::InvalidInput, "destination has no file name")
    })?;

    let (temp_path, mut temp_file) = create_temp(parent, file_name)?;
    let staged = write_contents(&mut temp_file).and_then(|()| temp_file.sync_all());
    drop(temp_file);
    if let Err(error) = staged {
        let _ = fs::remove_file(&temp_path);
        return Err(error);
    }

    Ok(StagedFile {
        temp_path,
        target_path: path.to_path_buf(),
        cleanup: true,
    })
}

/// Stages `bytes` in a sibling temporary file beside `path`, synced and closed, ready to publish.
pub(crate) fn stage_bytes(path: &Path, bytes: &[u8]) -> io::Result<StagedFile> {
    stage_with(path, |file| file.write_all(bytes))
}

/// Atomically writes to `path` using a custom writer callback, cleaning up the temporary file on
/// any write, sync, or rename error.
#[cfg(test)]
pub(crate) fn write_with(
    path: &Path,
    write_contents: impl FnOnce(&mut File) -> io::Result<()>,
) -> io::Result<()> {
    stage_with(path, write_contents)?.publish()
}

/// Atomically writes `bytes` to `path` via a sibling temporary file and rename.
pub(crate) fn write_bytes(path: &Path, bytes: &[u8]) -> io::Result<()> {
    stage_bytes(path, bytes)?.publish()
}

fn create_temp(parent: &Path, file_name: &OsStr) -> io::Result<(PathBuf, File)> {
    for _ in 0..32 {
        let sequence = TEMP_SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let mut temp_name = file_name.to_os_string();
        temp_name.push(format!(".tmp.{}.{}", std::process::id(), sequence));
        let path = parent.join(temp_name);
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(file) => return Ok((path, file)),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        "could not allocate a unique sibling temporary file",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    static TEST_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    fn temp_dir(label: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "gx-engine-atomic-file-{label}-{}-{}",
            std::process::id(),
            TEST_SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).expect("create test directory");
        path
    }

    #[test]
    fn write_bytes_publishes_new_and_replacement_files_without_leaving_temps() {
        let dir = temp_dir("publish");
        let target = dir.join("state.json");

        write_bytes(&target, b"first version").expect("initial publish");
        assert_eq!(fs::read(&target).expect("read initial"), b"first version");
        assert_eq!(fs::read_dir(&dir).expect("read dir").count(), 1);

        write_bytes(&target, b"second version").expect("replacement publish");
        assert_eq!(
            fs::read(&target).expect("read replacement"),
            b"second version"
        );
        assert_eq!(fs::read_dir(&dir).expect("read dir").count(), 1);

        fs::remove_dir_all(dir).expect("remove test directory");
    }

    #[test]
    fn write_failure_preserves_existing_target_and_cleans_up_temp_file() {
        let dir = temp_dir("write-fail");
        let target = dir.join("state.json");
        fs::write(&target, b"original bytes").expect("seed target");

        let error = write_with(&target, |file| {
            file.write_all(b"partial write")?;
            Err(io::Error::other("injected write error"))
        })
        .expect_err("write must fail");

        assert_eq!(error.kind(), io::ErrorKind::Other);
        assert_eq!(
            fs::read(&target).expect("target preserved"),
            b"original bytes"
        );
        assert_eq!(fs::read_dir(&dir).expect("read dir").count(), 1);

        fs::remove_dir_all(dir).expect("remove test directory");
    }

    #[test]
    fn rename_failure_cleans_up_temp_file() {
        let dir = temp_dir("rename-fail");
        // Renaming a file over a non-empty directory fails on both POSIX and Windows.
        let target_dir = dir.join("target-as-dir");
        fs::create_dir(&target_dir).expect("create target directory");
        fs::write(target_dir.join("sentinel"), b"keep").expect("populate target directory");

        let staged = stage_bytes(&target_dir, b"new bytes").expect("staging must succeed");
        assert_eq!(
            fs::read_dir(&dir).expect("read dir with temp").count(),
            2,
            "staged temp file should exist before publish"
        );

        staged
            .publish()
            .expect_err("renaming file over directory must fail");
        assert_eq!(
            fs::read_dir(&dir)
                .expect("read dir after failed publish")
                .count(),
            1,
            "failed publish must remove temporary file"
        );

        fs::remove_dir_all(dir).expect("remove test directory");
    }

    #[test]
    fn dropping_staged_file_without_publish_cleans_up_temp_file() {
        let dir = temp_dir("drop-cleanup");
        let target = dir.join("abandoned.json");

        {
            let _staged = stage_bytes(&target, b"staged bytes").expect("stage");
            assert_eq!(fs::read_dir(&dir).expect("read dir").count(), 1);
            assert!(!target.exists());
        }

        assert_eq!(
            fs::read_dir(&dir).expect("read dir after drop").count(),
            0,
            "dropping StagedFile without publish must remove temporary file"
        );

        fs::remove_dir_all(dir).expect("remove test directory");
    }

    #[test]
    fn missing_file_name_is_rejected_as_invalid_input() {
        for invalid in [Path::new(""), Path::new("/"), Path::new("dir/..")] {
            let error =
                write_bytes(invalid, b"data").expect_err("path without file name must fail");
            assert_eq!(
                error.kind(),
                io::ErrorKind::InvalidInput,
                "expected InvalidInput for '{}'",
                invalid.display()
            );
        }
    }
}
