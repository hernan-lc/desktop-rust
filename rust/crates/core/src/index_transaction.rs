use anyhow::{Context, Result};
use std::{
    fs::{self, File, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
};

#[path = "replace_file.rs"]
mod replace_file;
pub(crate) use replace_file::replace_file;
use replace_file::replace_file as replace_index_file;

pub(crate) struct IndexTransaction {
    path: PathBuf,
    lock_path: PathBuf,
    lock: Option<File>,
    committed: bool,
}
impl IndexTransaction {
    pub(crate) fn begin(path: &Path) -> Result<Self> {
        let mut lock_path = path.as_os_str().to_owned();
        lock_path.push(".lock");
        let lock_path = PathBuf::from(lock_path);
        let lock = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&lock_path)
            .context("Git index is locked; wait for the other Git operation to finish")?;
        let transaction = Self {
            path: path.to_owned(),
            lock_path,
            lock: Some(lock),
            committed: false,
        };
        if let Ok(metadata) = fs::metadata(path) {
            transaction
                .lock
                .as_ref()
                .expect("index lock is open")
                .set_permissions(metadata.permissions())?;
        }
        Ok(transaction)
    }
    pub(crate) fn commit(&mut self, bytes: &[u8]) -> Result<()> {
        let mut lock = self.lock.take().context("Git index lock is closed")?;
        lock.write_all(bytes)?;
        lock.sync_all()?;
        drop(lock);
        replace_index_file(&self.lock_path, &self.path)?;
        self.committed = true;
        #[cfg(unix)]
        File::open(self.path.parent().context("index has no parent")?)?.sync_all()?;
        Ok(())
    }
}
impl Drop for IndexTransaction {
    fn drop(&mut self) {
        if !self.committed {
            let _ = fs::remove_file(&self.lock_path);
        }
    }
}
