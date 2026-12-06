use std::collections::BTreeMap;
use std::io::{Read, Seek, SeekFrom, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};

use async_trait::async_trait;
use nfsserve::fs_util::{metadata_to_fattr3, path_setattr};
use nfsserve::nfs::{fattr3, fileid3, filename3, ftype3, nfspath3, nfsstat3, sattr3, set_size3};
use nfsserve::tcp::{NFSTcp, NFSTcpListener};
use nfsserve::vfs::{DirEntry, NFSFileSystem, ReadDirResult, VFSCapabilities};

use crate::budget::MountErrno;
use crate::sync_watch::{WorkspaceStagingDaemon, safe_relative_symlink_target};

const ROOT_FID: fileid3 = 1;

struct InodeTable {
    id_to_rel: BTreeMap<fileid3, PathBuf>,
    rel_to_id: BTreeMap<PathBuf, fileid3>,
    next_id: AtomicU64,
}

impl InodeTable {
    fn new() -> Self {
        let mut id_to_rel = BTreeMap::new();
        let mut rel_to_id = BTreeMap::new();
        id_to_rel.insert(ROOT_FID, PathBuf::new());
        rel_to_id.insert(PathBuf::new(), ROOT_FID);
        Self {
            id_to_rel,
            rel_to_id,
            next_id: AtomicU64::new(2),
        }
    }

    fn get_or_assign(&mut self, rel: PathBuf) -> fileid3 {
        if let Some(&id) = self.rel_to_id.get(&rel) {
            return id;
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        self.rel_to_id.insert(rel.clone(), id);
        self.id_to_rel.insert(id, rel);
        id
    }

    fn rel_for(&self, id: fileid3) -> Option<PathBuf> {
        self.id_to_rel.get(&id).cloned()
    }

    fn remove_rel(&mut self, rel: &Path) {
        if let Some(id) = self.rel_to_id.remove(rel) {
            self.id_to_rel.remove(&id);
        }
    }

    fn rename_rel(&mut self, from_rel: &Path, to_rel: PathBuf) {
        if let Some(existing_to) = self.rel_to_id.remove(&to_rel) {
            self.id_to_rel.remove(&existing_to);
        }
        if let Some(id) = self.rel_to_id.remove(from_rel) {
            self.rel_to_id.insert(to_rel.clone(), id);
            self.id_to_rel.insert(id, to_rel);
        }
    }
}

pub struct LoopbackNfsFs {
    daemon: Arc<WorkspaceStagingDaemon>,
    work_dir: PathBuf,
    inodes: RwLock<InodeTable>,
}

impl LoopbackNfsFs {
    pub fn new(daemon: Arc<WorkspaceStagingDaemon>) -> Self {
        let work_dir = daemon.work_dir.clone();
        Self {
            daemon,
            work_dir,
            inodes: RwLock::new(InodeTable::new()),
        }
    }

    fn full_path(&self, id: fileid3) -> Result<(PathBuf, PathBuf), nfsstat3> {
        let guard = self.inodes.read().unwrap_or_else(|e| e.into_inner());
        let Some(rel) = guard.rel_for(id) else {
            return Err(nfsstat3::NFS3ERR_STALE);
        };
        let full = if rel.as_os_str().is_empty() {
            self.work_dir.clone()
        } else {
            self.work_dir.join(&rel)
        };
        Ok((rel, full))
    }

    fn child_name(name: &filename3) -> Result<String, nfsstat3> {
        let s = std::str::from_utf8(&name.0).map_err(|_| nfsstat3::NFS3ERR_INVAL)?;
        if s.is_empty()
            || s.contains('/')
            || s == "."
            || s == ".."
            || s.starts_with(".brainfs.tmp.")
            || s.starts_with("._")
        {
            return Err(nfsstat3::NFS3ERR_INVAL);
        }
        Ok(s.to_string())
    }

    fn stat_fattr(&self, id: fileid3, rel: &Path, full: &Path) -> Result<fattr3, nfsstat3> {
        let meta = std::fs::symlink_metadata(full).map_err(map_io_err)?;
        let mut attr = metadata_to_fattr3(id, &meta);
        // Preserve executable bits (e.g., 0555 projected tools and 0755 scripts) accurately
        let real_mode = meta.permissions().mode() & 0o777;
        attr.mode = real_mode;
        if attr.ftype as u32 == ftype3::NF3DIR as u32 {
            attr.mode |= 0o700;
        } else if meta.is_file()
            && let Some(sz) = self.daemon.unhydrated_size(&rel.to_string_lossy())
        {
            attr.size = sz;
            attr.used = sz;
        }
        Ok(attr)
    }
}

fn map_io_err(err: std::io::Error) -> nfsstat3 {
    match err.kind() {
        std::io::ErrorKind::NotFound => nfsstat3::NFS3ERR_NOENT,
        std::io::ErrorKind::AlreadyExists => nfsstat3::NFS3ERR_EXIST,
        std::io::ErrorKind::PermissionDenied => nfsstat3::NFS3ERR_ACCES,
        std::io::ErrorKind::InvalidInput => nfsstat3::NFS3ERR_INVAL,
        _ => nfsstat3::NFS3ERR_IO,
    }
}

fn map_mount_errno(err: MountErrno) -> nfsstat3 {
    match err {
        MountErrno::Enospc => nfsstat3::NFS3ERR_NOSPC,
        MountErrno::Enoent => nfsstat3::NFS3ERR_NOENT,
        MountErrno::Eexist => nfsstat3::NFS3ERR_EXIST,
        MountErrno::Eacces | MountErrno::Eperm => nfsstat3::NFS3ERR_ACCES,
        MountErrno::Enotdir => nfsstat3::NFS3ERR_NOTDIR,
        MountErrno::Eisdir => nfsstat3::NFS3ERR_ISDIR,
        MountErrno::Einval => nfsstat3::NFS3ERR_INVAL,
        MountErrno::Eagain => nfsstat3::NFS3ERR_JUKEBOX,
        MountErrno::Emfile | MountErrno::Erange | MountErrno::E2big | MountErrno::Enodata
        | MountErrno::Eio => nfsstat3::NFS3ERR_IO,
    }
}

#[async_trait]
impl NFSFileSystem for LoopbackNfsFs {
    fn capabilities(&self) -> VFSCapabilities {
        VFSCapabilities::ReadWrite
    }

    fn root_dir(&self) -> fileid3 {
        ROOT_FID
    }

    async fn lookup(&self, dirid: fileid3, filename: &filename3) -> Result<fileid3, nfsstat3> {
        let raw_s = std::str::from_utf8(&filename.0).map_err(|_| nfsstat3::NFS3ERR_INVAL)?;
        if raw_s == "." {
            return Ok(dirid);
        }
        let (dir_rel, _) = self.full_path(dirid)?;
        if raw_s == ".." {
            let parent_rel = dir_rel.parent().map(Path::to_path_buf).unwrap_or_default();
            let mut guard = self.inodes.write().unwrap_or_else(|e| e.into_inner());
            return Ok(guard.get_or_assign(parent_rel));
        }
        if raw_s.starts_with(".brainfs.tmp.") || raw_s.starts_with("._") {
            return Err(nfsstat3::NFS3ERR_NOENT);
        }

        let name = Self::child_name(filename)?;
        let child_rel = if dir_rel.as_os_str().is_empty() {
            PathBuf::from(&name)
        } else {
            dir_rel.join(&name)
        };
        let child_full = self.work_dir.join(&child_rel);
        if std::fs::symlink_metadata(&child_full).is_err() {
            return Err(nfsstat3::NFS3ERR_NOENT);
        }
        let mut guard = self.inodes.write().unwrap_or_else(|e| e.into_inner());
        Ok(guard.get_or_assign(child_rel))
    }

    async fn getattr(&self, id: fileid3) -> Result<fattr3, nfsstat3> {
        let (rel, full) = self.full_path(id)?;
        self.stat_fattr(id, &rel, &full)
    }

    async fn setattr(&self, id: fileid3, setattr: sattr3) -> Result<fattr3, nfsstat3> {
        let (rel, full) = self.full_path(id)?;
        let rel_str = rel.to_string_lossy().to_string();
        match setattr.size {
            set_size3::size(0) => self.daemon.clear_unhydrated(&rel_str),
            set_size3::size(_) => {
                self.daemon
                    .ensure_hydrated(&rel_str)
                    .await
                    .map_err(map_mount_errno)?;
            }
            set_size3::Void => {}
        }
        path_setattr(&full, &setattr).await?;
        self.stat_fattr(id, &rel, &full)
    }

    async fn read(
        &self,
        id: fileid3,
        offset: u64,
        count: u32,
    ) -> Result<(Vec<u8>, bool), nfsstat3> {
        let (rel, full) = self.full_path(id)?;
        let _open = self
            .daemon
            .core
            .budget()
            .acquire_open_slot()
            .map_err(map_mount_errno)?;
        self.daemon
            .ensure_hydrated(&rel.to_string_lossy())
            .await
            .map_err(map_mount_errno)?;
        let mut file = std::fs::File::open(&full).map_err(map_io_err)?;
        let total_len = file.metadata().map_err(map_io_err)?.len();
        if offset >= total_len {
            return Ok((Vec::new(), true));
        }
        file.seek(SeekFrom::Start(offset)).map_err(map_io_err)?;
        let to_read = (count as u64).min(total_len - offset) as usize;
        let mut buf = vec![0u8; to_read];
        let n = file.read(&mut buf).map_err(map_io_err)?;
        buf.truncate(n);
        let eof = offset + (n as u64) >= total_len;
        Ok((buf, eof))
    }

    async fn write(&self, id: fileid3, offset: u64, data: &[u8]) -> Result<fattr3, nfsstat3> {
        let (rel, full) = self.full_path(id)?;
        let _open = self
            .daemon
            .core
            .budget()
            .acquire_open_slot()
            .map_err(map_mount_errno)?;
        self.daemon
            .ensure_hydrated(&rel.to_string_lossy())
            .await
            .map_err(map_mount_errno)?;
        let mut file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&full)
            .map_err(map_io_err)?;
        file.seek(SeekFrom::Start(offset)).map_err(map_io_err)?;
        file.write_all(data).map_err(map_io_err)?;
        file.flush().map_err(map_io_err)?;
        self.stat_fattr(id, &rel, &full)
    }

    async fn create(
        &self,
        dirid: fileid3,
        filename: &filename3,
        attr: sattr3,
    ) -> Result<(fileid3, fattr3), nfsstat3> {
        let name = Self::child_name(filename)?;
        let (dir_rel, dir_full) = self.full_path(dirid)?;
        let child_rel = if dir_rel.as_os_str().is_empty() {
            PathBuf::from(&name)
        } else {
            dir_rel.join(&name)
        };
        let child_full = dir_full.join(&name);
        self.daemon
            .clear_unhydrated(&child_rel.to_string_lossy());

        let _file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(&child_full)
            .map_err(map_io_err)?;
        let _ = path_setattr(&child_full, &attr).await;

        let id = self
            .inodes
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .get_or_assign(child_rel.clone());
        let fattr = self.stat_fattr(id, &child_rel, &child_full)?;
        Ok((id, fattr))
    }

    async fn create_exclusive(
        &self,
        dirid: fileid3,
        filename: &filename3,
    ) -> Result<fileid3, nfsstat3> {
        let name = Self::child_name(filename)?;
        let (dir_rel, dir_full) = self.full_path(dirid)?;
        let child_rel = if dir_rel.as_os_str().is_empty() {
            PathBuf::from(&name)
        } else {
            dir_rel.join(&name)
        };
        let child_full = dir_full.join(&name);
        self.daemon
            .clear_unhydrated(&child_rel.to_string_lossy());

        let _file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&child_full)
            .map_err(map_io_err)?;

        let id = self
            .inodes
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .get_or_assign(child_rel);
        Ok(id)
    }

    async fn mkdir(
        &self,
        dirid: fileid3,
        dirname: &filename3,
    ) -> Result<(fileid3, fattr3), nfsstat3> {
        let name = Self::child_name(dirname)?;
        let (dir_rel, dir_full) = self.full_path(dirid)?;
        let child_rel = if dir_rel.as_os_str().is_empty() {
            PathBuf::from(&name)
        } else {
            dir_rel.join(&name)
        };
        let child_full = dir_full.join(&name);
        std::fs::create_dir(&child_full).map_err(map_io_err)?;

        let id = self
            .inodes
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .get_or_assign(child_rel.clone());
        let fattr = self.stat_fattr(id, &child_rel, &child_full)?;
        Ok((id, fattr))
    }

    async fn remove(&self, dirid: fileid3, filename: &filename3) -> Result<(), nfsstat3> {
        let name = Self::child_name(filename)?;
        let (dir_rel, dir_full) = self.full_path(dirid)?;
        let child_rel = if dir_rel.as_os_str().is_empty() {
            PathBuf::from(&name)
        } else {
            dir_rel.join(&name)
        };
        let child_full = dir_full.join(&name);
        self.daemon
            .clear_unhydrated(&child_rel.to_string_lossy());
        let meta = std::fs::symlink_metadata(&child_full).map_err(map_io_err)?;
        if meta.is_dir() {
            std::fs::remove_dir(&child_full).map_err(map_io_err)?;
        } else {
            std::fs::remove_file(&child_full).map_err(map_io_err)?;
        }
        self.inodes
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .remove_rel(&child_rel);
        Ok(())
    }

    async fn rename(
        &self,
        from_dirid: fileid3,
        from_filename: &filename3,
        to_dirid: fileid3,
        to_filename: &filename3,
    ) -> Result<(), nfsstat3> {
        let from_name = Self::child_name(from_filename)?;
        let to_name = Self::child_name(to_filename)?;
        let (from_dir_rel, from_dir_full) = self.full_path(from_dirid)?;
        let (to_dir_rel, to_dir_full) = self.full_path(to_dirid)?;

        let from_rel = if from_dir_rel.as_os_str().is_empty() {
            PathBuf::from(&from_name)
        } else {
            from_dir_rel.join(&from_name)
        };
        let to_rel = if to_dir_rel.as_os_str().is_empty() {
            PathBuf::from(&to_name)
        } else {
            to_dir_rel.join(&to_name)
        };

        self.daemon
            .ensure_hydrated(&from_rel.to_string_lossy())
            .await
            .map_err(map_mount_errno)?;
        self.daemon.clear_unhydrated(&to_rel.to_string_lossy());

        std::fs::rename(from_dir_full.join(&from_name), to_dir_full.join(&to_name))
            .map_err(map_io_err)?;
        self.inodes
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .rename_rel(&from_rel, to_rel);
        Ok(())
    }

    async fn readdir(
        &self,
        dirid: fileid3,
        start_after: fileid3,
        max_entries: usize,
    ) -> Result<ReadDirResult, nfsstat3> {
        let (dir_rel, dir_full) = self.full_path(dirid)?;
        let rd = std::fs::read_dir(&dir_full).map_err(map_io_err)?;

        let mut names: Vec<String> = rd
            .flatten()
            .filter_map(|e| e.file_name().into_string().ok())
            .filter(|n| !n.starts_with("._") && !n.starts_with(".brainfs.tmp."))
            .collect();
        names.sort();

        let mut all_items: Vec<(fileid3, String, PathBuf, PathBuf)> =
            Vec::with_capacity(names.len());
        {
            let mut guard = self.inodes.write().unwrap_or_else(|e| e.into_inner());
            for n in names {
                let child_rel = if dir_rel.as_os_str().is_empty() {
                    PathBuf::from(&n)
                } else {
                    dir_rel.join(&n)
                };
                let fid = guard.get_or_assign(child_rel.clone());
                all_items.push((fid, n, child_rel, dir_full.clone()));
            }
        }

        let start_idx = if start_after == 0 {
            0
        } else {
            all_items
                .iter()
                .position(|(fid, _, _, _)| *fid == start_after)
                .map(|idx| idx + 1)
                .unwrap_or(all_items.len())
        };

        let mut entries = Vec::new();
        let mut idx = start_idx;
        while idx < all_items.len() && entries.len() < max_entries {
            let (fid, ref name, ref child_rel, ref d_full) = all_items[idx];
            let child_full = d_full.join(name);
            if let Ok(attr) = self.stat_fattr(fid, child_rel, &child_full) {
                entries.push(DirEntry {
                    fileid: fid,
                    name: name.as_bytes().into(),
                    attr,
                });
            }
            idx += 1;
        }

        Ok(ReadDirResult {
            entries,
            end: idx >= all_items.len(),
        })
    }

    async fn symlink(
        &self,
        dirid: fileid3,
        linkname: &filename3,
        symlink: &nfspath3,
        _attr: &sattr3,
    ) -> Result<(fileid3, fattr3), nfsstat3> {
        let name = Self::child_name(linkname)?;
        let target = std::str::from_utf8(&symlink.0).map_err(|_| nfsstat3::NFS3ERR_INVAL)?;
        if target.starts_with('/') {
            return Err(nfsstat3::NFS3ERR_ACCES);
        }
        let (dir_rel, dir_full) = self.full_path(dirid)?;
        let child_rel = if dir_rel.as_os_str().is_empty() {
            PathBuf::from(&name)
        } else {
            dir_rel.join(&name)
        };
        let safe_target = safe_relative_symlink_target(&child_rel.to_string_lossy(), target)
            .map_err(|_| nfsstat3::NFS3ERR_ACCES)?;
        let child_full = dir_full.join(&name);
        std::os::unix::fs::symlink(&safe_target, &child_full).map_err(map_io_err)?;

        let id = self
            .inodes
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .get_or_assign(child_rel.clone());
        let fattr = self.stat_fattr(id, &child_rel, &child_full)?;
        Ok((id, fattr))
    }

    async fn readlink(&self, id: fileid3) -> Result<nfspath3, nfsstat3> {
        let (_, full) = self.full_path(id)?;
        let target = std::fs::read_link(&full).map_err(map_io_err)?;
        Ok(target.to_string_lossy().as_bytes().into())
    }
}

pub async fn mount_nfs_macos(daemon: Arc<WorkspaceStagingDaemon>) -> Result<(), String> {
    let nfs_fs = LoopbackNfsFs::new(Arc::clone(&daemon));
    let listener = NFSTcpListener::bind("127.0.0.1:0", nfs_fs)
        .await
        .map_err(|e| format!("bind loopback NFSv3 server failed: {e}"))?;
    let port = listener.get_listen_port();

    let srv_handle = tokio::spawn(async move {
        let _ = listener.handle_forever().await;
    });

    // Give the listener task a tick to start accepting connections before mount_nfs connects
    tokio::time::sleep(std::time::Duration::from_millis(25)).await;

    let mount_path = daemon.user_mountpoint.clone();
    let opts = format!(
        "nolocks,vers=3,tcp,rsize=131072,wsize=131072,actimeo=0,port={port},mountport={port}"
    );
    let out = Command::new("/sbin/mount_nfs")
        .args(["-o", &opts, "127.0.0.1:/"])
        .arg(&mount_path)
        .output()
        .map_err(|e| format!("invoke /sbin/mount_nfs failed: {e}"))?;

    if !out.status.success() {
        srv_handle.abort();
        let stderr = String::from_utf8_lossy(&out.stderr);
        return Err(format!("mount_nfs failed: {stderr}"));
    }

    let mp_for_unmount = mount_path.clone();
    let unmount_hook = Arc::new(move || {
        let status = Command::new("/sbin/umount")
            .arg("-f")
            .arg(&mp_for_unmount)
            .status();
        if !status.is_ok_and(|s| s.success()) {
            let _ = Command::new("/usr/sbin/diskutil")
                .args(["unmount", "force"])
                .arg(&mp_for_unmount)
                .output();
        }
    });

    daemon.spawn_background_loops(false, Some(unmount_hook))?;
    Ok(())
}
