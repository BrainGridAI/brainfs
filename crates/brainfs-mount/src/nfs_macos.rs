use std::collections::BTreeMap;
use std::io::{Read, Seek, SeekFrom, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, RwLock};

use async_trait::async_trait;
use nfsserve::nfs::{
    fattr3, fileid3, filename3, ftype3, nfs_fh3, nfspath3, nfsstat3, nfstime3, sattr3, set_atime,
    set_mode3, set_mtime, set_size3, specdata3,
};
use nfsserve::tcp::{NFSTcp, NFSTcpListener};
use nfsserve::vfs::{DirEntry, NFSFileSystem, ReadDirResult, VFSCapabilities};
use sha2::{Digest, Sha256};

use crate::budget::MountErrno;
use crate::sync_watch::{
    AutoSync, ConfinedNodeStat, WorkspaceStagingDaemon, confined_lstat, confined_mkdirat,
    confined_open_dir_fd, confined_openat_file, confined_readdir_entries, confined_readlinkat,
    confined_symlinkat_new, confined_unlinkat, confined_utimensat, safe_relative_symlink_target,
};

const ROOT_FID: fileid3 = 1;

fn compute_fh_mac(secret: &[u8; 32], id: fileid3) -> [u8; 24] {
    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for i in 0..32 {
        ipad[i] ^= secret[i];
        opad[i] ^= secret[i];
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(b"brainfs-nfs-fh-v1:");
    inner.update(id.to_le_bytes());
    let inner_digest = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_digest);
    let full = outer.finalize();
    let mut tag = [0u8; 24];
    tag.copy_from_slice(&full[..24]);
    tag
}

fn safe_nofollow_setattr(work_dir: &Path, rel: &Path, setattr: &sattr3) -> Result<(), nfsstat3> {
    let lstat = confined_lstat(work_dir, rel).map_err(map_io_err)?;
    if lstat.is_symlink() {
        if !matches!(setattr.size, set_size3::Void) {
            return Err(nfsstat3::NFS3ERR_INVAL);
        }
        return Ok(());
    }

    let atime_spec = match setattr.atime {
        set_atime::SET_TO_SERVER_TIME => libc::timespec {
            tv_sec: 0,
            tv_nsec: libc::UTIME_NOW,
        },
        set_atime::SET_TO_CLIENT_TIME(t) => libc::timespec {
            tv_sec: t.seconds as i64,
            tv_nsec: (t.nseconds as i64).min(999_999_999),
        },
        _ => libc::timespec {
            tv_sec: 0,
            tv_nsec: libc::UTIME_OMIT,
        },
    };
    let mtime_spec = match setattr.mtime {
        set_mtime::SET_TO_SERVER_TIME => libc::timespec {
            tv_sec: 0,
            tv_nsec: libc::UTIME_NOW,
        },
        set_mtime::SET_TO_CLIENT_TIME(t) => libc::timespec {
            tv_sec: t.seconds as i64,
            tv_nsec: (t.nseconds as i64).min(999_999_999),
        },
        _ => libc::timespec {
            tv_sec: 0,
            tv_nsec: libc::UTIME_OMIT,
        },
    };
    if atime_spec.tv_nsec != libc::UTIME_OMIT || mtime_spec.tv_nsec != libc::UTIME_OMIT {
        let times = [atime_spec, mtime_spec];
        let _ = confined_utimensat(work_dir, rel, &times);
    }

    if lstat.is_dir() {
        if !matches!(setattr.size, set_size3::Void) {
            return Err(nfsstat3::NFS3ERR_ISDIR);
        }
        if let set_mode3::mode(mode) = setattr.mode {
            let dir_fd = confined_open_dir_fd(work_dir, rel).map_err(map_io_err)?;
            let eff = ((mode & 0o777) | 0o700) as libc::mode_t;
            if unsafe { libc::fchmod(dir_fd.as_raw_fd(), eff) } < 0 {
                return Err(map_io_err(std::io::Error::last_os_error()));
            }
        }
        return Ok(());
    }

    let want_trunc = match setattr.size {
        set_size3::size(sz) => Some(sz),
        set_size3::Void => None,
    };
    let want_mode = match setattr.mode {
        set_mode3::mode(m) => Some((m & 0o777) | 0o200),
        set_mode3::Void => None,
    };
    if want_trunc.is_some() || want_mode.is_some() {
        let oflags = if want_trunc.is_some() {
            libc::O_RDWR
        } else {
            libc::O_RDONLY
        };
        let f = confined_openat_file(work_dir, rel, oflags, 0).map_err(map_io_err)?;
        if let Some(m) = want_mode {
            f.set_permissions(std::fs::Permissions::from_mode(m))
                .map_err(map_io_err)?;
        }
        if let Some(sz) = want_trunc {
            f.set_len(sz).map_err(map_io_err)?;
        }
    }
    Ok(())
}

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

    fn rotate_rel(&mut self, rel: &Path) {
        if rel.as_os_str().is_empty() {
            return;
        }
        if let Some(old_id) = self.rel_to_id.remove(rel) {
            self.id_to_rel.remove(&old_id);
            let fresh = self.next_id.fetch_add(1, Ordering::SeqCst);
            let owned = rel.to_path_buf();
            self.rel_to_id.insert(owned.clone(), fresh);
            self.id_to_rel.insert(fresh, owned);
        }
    }

    fn remove_rel(&mut self, rel: &Path) {
        if let Some(id) = self.rel_to_id.remove(rel) {
            self.id_to_rel.remove(&id);
        }
    }

    fn rename_rel(&mut self, from_rel: &Path, to_rel: PathBuf) {
        let doomed_dest: Vec<PathBuf> = self
            .rel_to_id
            .keys()
            .filter(|k| *k == &to_rel || k.starts_with(&to_rel))
            .cloned()
            .collect();
        for d in doomed_dest {
            if let Some(existing_to) = self.rel_to_id.remove(&d) {
                self.id_to_rel.remove(&existing_to);
            }
        }
        let moving: Vec<PathBuf> = self
            .rel_to_id
            .keys()
            .filter(|k| *k == from_rel || k.starts_with(from_rel))
            .cloned()
            .collect();
        for m in moving {
            if let Some(id) = self.rel_to_id.remove(&m) {
                let updated = if m == from_rel {
                    to_rel.clone()
                } else if let Ok(suffix) = m.strip_prefix(from_rel) {
                    to_rel.join(suffix)
                } else {
                    to_rel.clone()
                };
                self.rel_to_id.insert(updated.clone(), id);
                self.id_to_rel.insert(id, updated);
            }
        }
    }
}

pub struct LoopbackNfsFs {
    daemon: Arc<WorkspaceStagingDaemon>,
    work_dir: PathBuf,
    inodes: Arc<RwLock<InodeTable>>,
    fh_secret: [u8; 32],
    mount_secret_path: Vec<u8>,
    mount_window_open: Arc<AtomicBool>,
    owner_uid: u32,
    owner_gid: u32,
}

impl LoopbackNfsFs {
    pub fn new(
        daemon: Arc<WorkspaceStagingDaemon>,
        mount_secret: &str,
        mount_window_open: Arc<AtomicBool>,
    ) -> Self {
        let work_dir = daemon.work_dir.clone();
        let inodes = Arc::new(RwLock::new(InodeTable::new()));
        let inodes_for_hook = Arc::clone(&inodes);
        daemon.set_remote_update_hook(Arc::new(move |rel_str: &str| {
            let clean = rel_str.trim_matches('/');
            if !clean.is_empty() {
                inodes_for_hook
                    .write()
                    .unwrap_or_else(|e| e.into_inner())
                    .rotate_rel(Path::new(clean));
            }
        }));
        let mut fh_secret = [0u8; 32];
        fh_secret[..16].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
        fh_secret[16..].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
        let (owner_uid, owner_gid) = unsafe { (libc::geteuid(), libc::getegid()) };
        Self {
            daemon,
            work_dir,
            inodes,
            fh_secret,
            mount_secret_path: format!("/{mount_secret}").into_bytes(),
            mount_window_open,
            owner_uid,
            owner_gid,
        }
    }

    fn resolve_entry(&self, id: fileid3) -> Result<PathBuf, nfsstat3> {
        let guard = self.inodes.read().unwrap_or_else(|e| e.into_inner());
        let Some(rel) = guard.rel_for(id) else {
            return Err(nfsstat3::NFS3ERR_STALE);
        };
        Ok(rel)
    }

    fn resolve_dir(&self, dirid: fileid3) -> Result<PathBuf, nfsstat3> {
        let rel = self.resolve_entry(dirid)?;
        let st = confined_lstat(&self.work_dir, &rel).map_err(map_io_err)?;
        if st.is_symlink() || !st.is_dir() {
            return Err(nfsstat3::NFS3ERR_NOTDIR);
        }
        Ok(rel)
    }

    fn child_name(name: &filename3) -> Result<String, nfsstat3> {
        let s = std::str::from_utf8(&name.0).map_err(|_| nfsstat3::NFS3ERR_INVAL)?;
        if s.is_empty()
            || s.contains('/')
            || s.contains('\0')
            || s == "."
            || s == ".."
            || s.starts_with(".brainfs.tmp.")
            || s.starts_with("._")
        {
            return Err(nfsstat3::NFS3ERR_INVAL);
        }
        Ok(s.to_string())
    }

    fn stat_to_fattr3(&self, id: fileid3, rel: &Path, st: &ConfinedNodeStat) -> fattr3 {
        let ftype = if st.is_symlink() {
            ftype3::NF3LNK
        } else if st.is_dir() {
            ftype3::NF3DIR
        } else {
            ftype3::NF3REG
        };
        let real_mode = st.mode & 0o777;
        let mode = if rel.as_os_str().is_empty() {
            0o700
        } else if st.is_dir() {
            (real_mode & 0o700) | 0o700
        } else {
            real_mode
        };
        let mut size = st.size;
        if st.is_file()
            && let Some(sz) = self.daemon.unhydrated_size(&rel.to_string_lossy())
        {
            size = sz;
        }
        fattr3 {
            ftype,
            mode,
            nlink: if st.is_dir() { 2 } else { 1 },
            uid: self.owner_uid,
            gid: self.owner_gid,
            size,
            used: size,
            rdev: specdata3::default(),
            fsid: 0,
            fileid: id,
            atime: nfstime3 {
                seconds: st.atime_sec.max(0) as u32,
                nseconds: st.atime_nsec.clamp(0, 999_999_999) as u32,
            },
            mtime: nfstime3 {
                seconds: st.mtime_sec.max(0) as u32,
                nseconds: st.mtime_nsec.clamp(0, 999_999_999) as u32,
            },
            ctime: nfstime3 {
                seconds: st.ctime_sec.max(0) as u32,
                nseconds: st.ctime_nsec.clamp(0, 999_999_999) as u32,
            },
        }
    }

    fn stat_fattr(&self, id: fileid3, rel: &Path) -> Result<fattr3, nfsstat3> {
        let st = confined_lstat(&self.work_dir, rel).map_err(map_io_err)?;
        Ok(self.stat_to_fattr3(id, rel, &st))
    }
}

fn map_io_err(err: std::io::Error) -> nfsstat3 {
    // NFSv3 has its own code for these errors. With NFS3ERR_IO the client reports EIO, and a
    // recursive delete that waits for ENOTEMPTY from rmdir of a full directory stops.
    match err.raw_os_error() {
        Some(libc::ENOTEMPTY) => return nfsstat3::NFS3ERR_NOTEMPTY,
        Some(libc::ENOTDIR) => return nfsstat3::NFS3ERR_NOTDIR,
        Some(libc::EISDIR) => return nfsstat3::NFS3ERR_ISDIR,
        Some(libc::ENAMETOOLONG) => return nfsstat3::NFS3ERR_NAMETOOLONG,
        Some(libc::EXDEV) => return nfsstat3::NFS3ERR_XDEV,
        Some(libc::ENOSPC) => return nfsstat3::NFS3ERR_NOSPC,
        Some(libc::EDQUOT) => return nfsstat3::NFS3ERR_DQUOT,
        Some(libc::EROFS) => return nfsstat3::NFS3ERR_ROFS,
        Some(libc::EFBIG) => return nfsstat3::NFS3ERR_FBIG,
        Some(libc::EMLINK) => return nfsstat3::NFS3ERR_MLINK,
        _ => {}
    }
    match err.kind() {
        std::io::ErrorKind::NotFound => nfsstat3::NFS3ERR_NOENT,
        std::io::ErrorKind::AlreadyExists => nfsstat3::NFS3ERR_EXIST,
        std::io::ErrorKind::PermissionDenied => nfsstat3::NFS3ERR_ACCES,
        std::io::ErrorKind::InvalidInput => nfsstat3::NFS3ERR_INVAL,
        std::io::ErrorKind::DirectoryNotEmpty => nfsstat3::NFS3ERR_NOTEMPTY,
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
        MountErrno::Emfile
        | MountErrno::Erange
        | MountErrno::E2big
        | MountErrno::Enodata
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

    fn id_to_fh(&self, id: fileid3) -> nfs_fh3 {
        let tag = compute_fh_mac(&self.fh_secret, id);
        let mut data = Vec::with_capacity(32);
        data.extend_from_slice(&id.to_le_bytes());
        data.extend_from_slice(&tag);
        nfs_fh3 { data }
    }

    fn fh_to_id(&self, fh: &nfs_fh3) -> Result<fileid3, nfsstat3> {
        if fh.data.len() != 32 {
            return Err(nfsstat3::NFS3ERR_BADHANDLE);
        }
        let mut id_bytes = [0u8; 8];
        id_bytes.copy_from_slice(&fh.data[..8]);
        let id = u64::from_le_bytes(id_bytes);
        let expected = compute_fh_mac(&self.fh_secret, id);
        let mut diff = 0u8;
        for (a, b) in expected.iter().zip(fh.data[8..32].iter()) {
            diff |= a ^ b;
        }
        if diff != 0 {
            return Err(nfsstat3::NFS3ERR_BADHANDLE);
        }
        Ok(id)
    }

    async fn path_to_id(&self, path: &[u8]) -> Result<fileid3, nfsstat3> {
        if path.len() != self.mount_secret_path.len() {
            return Err(nfsstat3::NFS3ERR_ACCES);
        }
        let mut diff = 0u8;
        for (a, b) in path.iter().zip(self.mount_secret_path.iter()) {
            diff |= a ^ b;
        }
        if diff != 0 {
            return Err(nfsstat3::NFS3ERR_ACCES);
        }
        if !self.mount_window_open.swap(false, Ordering::SeqCst) {
            return Err(nfsstat3::NFS3ERR_ACCES);
        }
        Ok(ROOT_FID)
    }

    async fn lookup(&self, dirid: fileid3, filename: &filename3) -> Result<fileid3, nfsstat3> {
        let raw_s = std::str::from_utf8(&filename.0).map_err(|_| nfsstat3::NFS3ERR_INVAL)?;
        let dir_rel = self.resolve_dir(dirid)?;
        if raw_s == "." {
            return Ok(dirid);
        }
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
        if confined_lstat(&self.work_dir, &child_rel).is_err() {
            return Err(nfsstat3::NFS3ERR_NOENT);
        }
        let mut guard = self.inodes.write().unwrap_or_else(|e| e.into_inner());
        Ok(guard.get_or_assign(child_rel))
    }

    async fn getattr(&self, id: fileid3) -> Result<fattr3, nfsstat3> {
        let rel = self.resolve_entry(id)?;
        self.stat_fattr(id, &rel)
    }

    async fn setattr(&self, id: fileid3, setattr: sattr3) -> Result<fattr3, nfsstat3> {
        let rel = self.resolve_entry(id)?;
        let rel_str = rel.to_string_lossy().to_string();
        match setattr.size {
            set_size3::size(0) => {}
            set_size3::size(_) => {
                self.daemon
                    .ensure_hydrated(&rel_str)
                    .await
                    .map_err(map_mount_errno)?;
            }
            set_size3::Void => {}
        }
        let _wg = self.daemon.acquire_write_guard(&rel_str);
        if matches!(setattr.size, set_size3::size(0)) {
            self.daemon.clear_unhydrated(&rel_str);
        }
        safe_nofollow_setattr(&self.work_dir, &rel, &setattr)?;
        // A size or mode change is a local change. An access or modification time change alone
        // (`touch`, Finder metadata) changes no content, so it starts no background save.
        if !matches!(setattr.size, set_size3::Void) || !matches!(setattr.mode, set_mode3::Void) {
            self.daemon.note_local_activity();
        }
        drop(_wg);
        self.stat_fattr(id, &rel)
    }

    async fn read(
        &self,
        id: fileid3,
        offset: u64,
        count: u32,
    ) -> Result<(Vec<u8>, bool), nfsstat3> {
        let rel = self.resolve_entry(id)?;
        let lstat = confined_lstat(&self.work_dir, &rel).map_err(map_io_err)?;
        if lstat.is_symlink() {
            return Err(nfsstat3::NFS3ERR_INVAL);
        }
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
        let mut file =
            confined_openat_file(&self.work_dir, &rel, libc::O_RDONLY, 0).map_err(map_io_err)?;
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
        let rel = self.resolve_entry(id)?;
        let lstat = confined_lstat(&self.work_dir, &rel).map_err(map_io_err)?;
        if lstat.is_symlink() {
            return Err(nfsstat3::NFS3ERR_INVAL);
        }
        let _open = self
            .daemon
            .core
            .budget()
            .acquire_open_slot()
            .map_err(map_mount_errno)?;
        let rel_str = rel.to_string_lossy().to_string();
        self.daemon
            .ensure_hydrated(&rel_str)
            .await
            .map_err(map_mount_errno)?;
        self.daemon.inc_open_write(&rel_str);
        self.daemon.keep_dirty();
        let write_res = (|| -> Result<(), nfsstat3> {
            let mut file =
                confined_openat_file(&self.work_dir, &rel, libc::O_RDWR, 0).map_err(map_io_err)?;
            file.seek(SeekFrom::Start(offset)).map_err(map_io_err)?;
            file.write_all(data).map_err(map_io_err)?;
            file.flush().map_err(map_io_err)?;
            Ok(())
        })();
        self.daemon.dec_open_write(&rel_str);
        // NFSv3 has no close: the end of each WRITE call starts the quiet period.
        self.daemon.note_local_activity();
        write_res?;
        self.stat_fattr(id, &rel)
    }

    async fn create(
        &self,
        dirid: fileid3,
        filename: &filename3,
        attr: sattr3,
    ) -> Result<(fileid3, fattr3), nfsstat3> {
        let name = Self::child_name(filename)?;
        let dir_rel = self.resolve_dir(dirid)?;
        let child_rel = if dir_rel.as_os_str().is_empty() {
            PathBuf::from(&name)
        } else {
            dir_rel.join(&name)
        };
        let child_rel_str = child_rel.to_string_lossy().to_string();
        let _wg = self.daemon.acquire_write_guard(&child_rel_str);
        self.daemon.clear_unhydrated(&child_rel_str);

        let _file = confined_openat_file(
            &self.work_dir,
            &child_rel,
            libc::O_WRONLY | libc::O_CREAT | libc::O_TRUNC,
            0o644,
        )
        .map_err(map_io_err)?;
        self.daemon.note_local_activity();
        let _ = safe_nofollow_setattr(&self.work_dir, &child_rel, &attr);
        drop(_wg);

        let id = self
            .inodes
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .get_or_assign(child_rel.clone());
        let fattr = self.stat_fattr(id, &child_rel)?;
        Ok((id, fattr))
    }

    async fn create_exclusive(
        &self,
        dirid: fileid3,
        filename: &filename3,
    ) -> Result<fileid3, nfsstat3> {
        let name = Self::child_name(filename)?;
        let dir_rel = self.resolve_dir(dirid)?;
        let child_rel = if dir_rel.as_os_str().is_empty() {
            PathBuf::from(&name)
        } else {
            dir_rel.join(&name)
        };
        let child_rel_str = child_rel.to_string_lossy().to_string();
        let _wg = self.daemon.acquire_write_guard(&child_rel_str);
        self.daemon.clear_unhydrated(&child_rel_str);

        let _file = confined_openat_file(
            &self.work_dir,
            &child_rel,
            libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL,
            0o644,
        )
        .map_err(map_io_err)?;
        self.daemon.note_local_activity();
        drop(_wg);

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
        let dir_rel = self.resolve_dir(dirid)?;
        let child_rel = if dir_rel.as_os_str().is_empty() {
            PathBuf::from(&name)
        } else {
            dir_rel.join(&name)
        };
        confined_mkdirat(&self.work_dir, &child_rel, 0o700).map_err(map_io_err)?;

        let id = self
            .inodes
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .get_or_assign(child_rel.clone());
        let fattr = self.stat_fattr(id, &child_rel)?;
        Ok((id, fattr))
    }

    async fn remove(&self, dirid: fileid3, filename: &filename3) -> Result<(), nfsstat3> {
        let name = Self::child_name(filename)?;
        let dir_rel = self.resolve_dir(dirid)?;
        let child_rel = if dir_rel.as_os_str().is_empty() {
            PathBuf::from(&name)
        } else {
            dir_rel.join(&name)
        };
        let child_rel_str = child_rel.to_string_lossy().to_string();
        let _wg = self.daemon.acquire_write_guard(&child_rel_str);
        self.daemon.clear_unhydrated(&child_rel_str);
        let lstat = confined_lstat(&self.work_dir, &child_rel).map_err(map_io_err)?;
        if lstat.is_dir() && !lstat.is_symlink() {
            confined_unlinkat(&self.work_dir, &child_rel, true).map_err(map_io_err)?;
        } else {
            confined_unlinkat(&self.work_dir, &child_rel, false).map_err(map_io_err)?;
            self.daemon.note_local_activity();
        }
        drop(_wg);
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
        let from_dir_rel = self.resolve_dir(from_dirid)?;
        let to_dir_rel = self.resolve_dir(to_dirid)?;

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

        let from_st = confined_lstat(&self.work_dir, &from_rel).map_err(map_io_err)?;
        let from_str = from_rel.to_string_lossy().to_string();
        let to_str = to_rel.to_string_lossy().to_string();
        if !from_st.is_symlink() && !from_st.is_dir() {
            self.daemon
                .ensure_hydrated(&from_str)
                .await
                .map_err(map_mount_errno)?;
        }

        self.daemon
            .rename_staging_with_unhydrated(&from_str, &to_str, false)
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
        let dir_rel = self.resolve_dir(dirid)?;
        let raw_entries = confined_readdir_entries(&self.work_dir, &dir_rel).map_err(map_io_err)?;

        let mut all_items: Vec<(fileid3, String, PathBuf, ConfinedNodeStat)> =
            Vec::with_capacity(raw_entries.len());
        {
            let mut guard = self.inodes.write().unwrap_or_else(|e| e.into_inner());
            for (n, raw_st) in raw_entries {
                if n.starts_with("._") || n.starts_with(".brainfs.tmp.") {
                    continue;
                }
                let child_rel = if dir_rel.as_os_str().is_empty() {
                    PathBuf::from(&n)
                } else {
                    dir_rel.join(&n)
                };
                let fid = guard.get_or_assign(child_rel.clone());
                all_items.push((fid, n, child_rel, ConfinedNodeStat::from_libc_stat(&raw_st)));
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
            let (fid, ref name, ref child_rel, ref st) = all_items[idx];
            let attr = self.stat_to_fattr3(fid, child_rel, st);
            entries.push(DirEntry {
                fileid: fid,
                name: name.as_bytes().into(),
                attr,
            });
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
        let _ns_read = self.daemon.lock_namespace_read();
        let dir_rel = self.resolve_dir(dirid)?;
        let child_rel = if dir_rel.as_os_str().is_empty() {
            PathBuf::from(&name)
        } else {
            dir_rel.join(&name)
        };
        let safe_target = safe_relative_symlink_target(&child_rel.to_string_lossy(), target)
            .map_err(|_| nfsstat3::NFS3ERR_ACCES)?;
        let _wg = self
            .daemon
            .acquire_write_guard(&child_rel.to_string_lossy());
        confined_symlinkat_new(&self.work_dir, &child_rel, &safe_target).map_err(map_io_err)?;
        self.daemon.note_local_activity();
        drop(_wg);
        drop(_ns_read);

        let id = self
            .inodes
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .get_or_assign(child_rel.clone());
        let fattr = self.stat_fattr(id, &child_rel)?;
        Ok((id, fattr))
    }

    async fn readlink(&self, id: fileid3) -> Result<nfspath3, nfsstat3> {
        let rel = self.resolve_entry(id)?;
        let target = confined_readlinkat(&self.work_dir, &rel).map_err(map_io_err)?;
        Ok(target.into())
    }
}

const MAX_RPC_RECORD_BYTES: usize = 16 * 1024 * 1024;
const RPC_CALL: u32 = 0;
const RPC_REPLY: u32 = 1;
const RPC_VERSION_2: u32 = 2;
const RPC_MSG_ACCEPTED: u32 = 0;
const RPC_MSG_DENIED: u32 = 1;
const RPC_ACCEPT_SUCCESS: u32 = 0;
const RPC_ACCEPT_PROG_UNAVAIL: u32 = 1;
const RPC_ACCEPT_PROC_UNAVAIL: u32 = 3;
const RPC_ACCEPT_GARBAGE_ARGS: u32 = 4;
const RPC_REJECT_AUTH_ERROR: u32 = 1;
const RPC_AUTH_TOOWEAK: u32 = 5;
const AUTH_FLAVOR_UNIX: u32 = 1;
const NFS_PROGRAM: u32 = 100003;
const NFS_V3: u32 = 3;
const MOUNT_PROGRAM: u32 = 100005;

fn read_be_u32(buf: &[u8], offset: usize) -> Option<u32> {
    let slice = buf.get(offset..offset.checked_add(4)?)?;
    Some(u32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn encode_rpc_record_u32s(words: &[u32]) -> Vec<u8> {
    let byte_len = words.len() * 4;
    let mut out = Vec::with_capacity(4 + byte_len);
    out.extend_from_slice(&((byte_len as u32) | 0x8000_0000).to_be_bytes());
    for w in words {
        out.extend_from_slice(&w.to_be_bytes());
    }
    out
}

fn encode_rpc_record_bytes(payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(4 + payload.len());
    out.extend_from_slice(&((payload.len() as u32) | 0x8000_0000).to_be_bytes());
    out.extend_from_slice(payload);
    out
}

async fn read_rpc_record<R: tokio::io::AsyncRead + Unpin>(
    reader: &mut R,
) -> std::io::Result<Option<Vec<u8>>> {
    use tokio::io::AsyncReadExt;

    let mut assembled = Vec::new();
    let mut first_fragment = true;
    loop {
        let mut hdr = [0u8; 4];
        match reader.read_exact(&mut hdr).await {
            Ok(_) => {}
            Err(e) if first_fragment && e.kind() == std::io::ErrorKind::UnexpectedEof => {
                return Ok(None);
            }
            Err(e) => return Err(e),
        }
        first_fragment = false;
        let raw = u32::from_be_bytes(hdr);
        let last = (raw & 0x8000_0000) != 0;
        let frag_len = (raw & 0x7fff_ffff) as usize;
        if assembled.len().saturating_add(frag_len) > MAX_RPC_RECORD_BYTES {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "ONC RPC record exceeds 16 MiB cap",
            ));
        }
        let start = assembled.len();
        assembled.resize(start + frag_len, 0);
        reader.read_exact(&mut assembled[start..]).await?;
        if last {
            return Ok(Some(assembled));
        }
    }
}

fn parse_auth_unix_uid(cred_body: &[u8]) -> Option<u32> {
    // RFC 5531 Appendix A (`auth_unix`): stamp(4) + machinename_len(4) + padded_name + uid(4) + gid(4)
    let machine_len = read_be_u32(cred_body, 4)? as usize;
    if machine_len > 255 {
        return None;
    }
    let padded_machine = (machine_len + 3) & !3;
    let uid_offset = 8usize.checked_add(padded_machine)?;
    // Require both uid(4) and gid(4) to be present
    let _gid = read_be_u32(cred_body, uid_offset.checked_add(4)?)?;
    read_be_u32(cred_body, uid_offset)
}

/// Inspects an incoming ONC RPC `CALL` record (`RFC 5531` + `RFC 1813`).
/// Returns `None` when the call is authorized to pass through to `nfsserve`,
/// or `Some(reply_record_bytes)` to reject it immediately without touching `nfsserve`.
fn filter_onc_rpc_call(
    record: &[u8],
    owner_uid: u32,
    authorized_peer_uid: Option<u32>,
) -> Option<Vec<u8>> {
    let Some(xid) = read_be_u32(record, 0) else {
        return Some(Vec::new());
    };
    let Some(mtype) = read_be_u32(record, 4) else {
        return Some(encode_rpc_record_u32s(&[
            xid,
            RPC_REPLY,
            RPC_MSG_ACCEPTED,
            0,
            0,
            RPC_ACCEPT_GARBAGE_ARGS,
        ]));
    };
    let Some(rpcvers) = read_be_u32(record, 8) else {
        return Some(encode_rpc_record_u32s(&[
            xid,
            RPC_REPLY,
            RPC_MSG_ACCEPTED,
            0,
            0,
            RPC_ACCEPT_GARBAGE_ARGS,
        ]));
    };
    if mtype != RPC_CALL || rpcvers != RPC_VERSION_2 {
        return Some(encode_rpc_record_u32s(&[
            xid,
            RPC_REPLY,
            RPC_MSG_ACCEPTED,
            0,
            0,
            RPC_ACCEPT_GARBAGE_ARGS,
        ]));
    }
    let (Some(prog), Some(vers), Some(proc_num), Some(cred_flavor), Some(cred_len_u32)) = (
        read_be_u32(record, 12),
        read_be_u32(record, 16),
        read_be_u32(record, 20),
        read_be_u32(record, 24),
        read_be_u32(record, 28),
    ) else {
        return Some(encode_rpc_record_u32s(&[
            xid,
            RPC_REPLY,
            RPC_MSG_ACCEPTED,
            0,
            0,
            RPC_ACCEPT_GARBAGE_ARGS,
        ]));
    };

    // Procedure 0 (`NULL`) is an unauthenticated liveness ping in both MOUNT and NFSv3.
    if (prog == NFS_PROGRAM || prog == MOUNT_PROGRAM) && proc_num == 0 {
        return None;
    }

    let cred_len = cred_len_u32 as usize;
    if cred_len > 400 || record.len() < 32usize.saturating_add(cred_len) {
        return Some(encode_rpc_record_u32s(&[
            xid,
            RPC_REPLY,
            RPC_MSG_DENIED,
            RPC_REJECT_AUTH_ERROR,
            RPC_AUTH_TOOWEAK,
        ]));
    }

    let is_authorized = if cred_flavor == AUTH_FLAVOR_UNIX {
        if let Some(caller_uid) = parse_auth_unix_uid(&record[32..32 + cred_len]) {
            caller_uid == owner_uid || caller_uid == 0 || authorized_peer_uid == Some(caller_uid)
        } else {
            false
        }
    } else {
        false
    };

    if is_authorized {
        return None;
    }

    // Reject unauthorized caller UID before forwarding to `nfsserve`!
    if prog == NFS_PROGRAM && vers == NFS_V3 {
        let mut words = vec![
            xid,
            RPC_REPLY,
            RPC_MSG_ACCEPTED,
            0, // verifier flavor AUTH_NONE
            0, // verifier length 0
        ];
        match proc_num {
            // NFSPROC3_ACCESS (4): return NFS3_OK with 0 granted access bits (`access = 0`)
            // so macOS XNU VFS denies open/lookup/readdir/write with EACCES immediately.
            4 => {
                words.extend_from_slice(&[
                    RPC_ACCEPT_SUCCESS,
                    nfsstat3::NFS3_OK as u32,
                    0, // post_op_attr: attributes_follow = FALSE
                    0, // access3 = 0 (no bits granted)
                ]);
            }
            // GETATTR (1): fail arm has void body
            1 => {
                words.extend_from_slice(&[RPC_ACCEPT_SUCCESS, nfsstat3::NFS3ERR_ACCES as u32]);
            }
            // LOOKUP(3), READLINK(5), READ(6), READDIR(16), READDIRPLUS(17), FSSTAT(18), FSINFO(19), PATHCONF(20):
            // fail arm has 1 `post_op_attr` (`FALSE = 0`)
            3 | 5 | 6 | 16 | 17 | 18 | 19 | 20 => {
                words.extend_from_slice(&[RPC_ACCEPT_SUCCESS, nfsstat3::NFS3ERR_ACCES as u32, 0]);
            }
            // SETATTR(2), WRITE(7), CREATE(8), MKDIR(9), SYMLINK(10), MKNOD(11), REMOVE(12), RMDIR(13), COMMIT(21):
            // fail arm has 1 `wcc_data` (`pre_op_attr = 0`, `post_op_attr = 0`)
            2 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 21 => {
                words.extend_from_slice(&[
                    RPC_ACCEPT_SUCCESS,
                    nfsstat3::NFS3ERR_ACCES as u32,
                    0,
                    0,
                ]);
            }
            // LINK (15): fail arm has `post_op_attr (0)` + `wcc_data (0, 0)`
            15 => {
                words.extend_from_slice(&[
                    RPC_ACCEPT_SUCCESS,
                    nfsstat3::NFS3ERR_ACCES as u32,
                    0,
                    0,
                    0,
                ]);
            }
            // RENAME (14): fail arm has `fromdir_wcc (0, 0)` + `todir_wcc (0, 0)`
            14 => {
                words.extend_from_slice(&[
                    RPC_ACCEPT_SUCCESS,
                    nfsstat3::NFS3ERR_ACCES as u32,
                    0,
                    0,
                    0,
                    0,
                ]);
            }
            _ => {
                words.push(RPC_ACCEPT_PROC_UNAVAIL);
            }
        }
        return Some(encode_rpc_record_u32s(&words));
    }

    if prog == MOUNT_PROGRAM {
        if proc_num == 1 {
            // MOUNTPROC3_MNT: `MNT3ERR_ACCES = 13` (void fail arm)
            return Some(encode_rpc_record_u32s(&[
                xid,
                RPC_REPLY,
                RPC_MSG_ACCEPTED,
                0,
                0,
                RPC_ACCEPT_SUCCESS,
                13,
            ]));
        }
        return Some(encode_rpc_record_u32s(&[
            xid,
            RPC_REPLY,
            RPC_MSG_DENIED,
            RPC_REJECT_AUTH_ERROR,
            RPC_AUTH_TOOWEAK,
        ]));
    }

    Some(encode_rpc_record_u32s(&[
        xid,
        RPC_REPLY,
        RPC_MSG_ACCEPTED,
        0,
        0,
        RPC_ACCEPT_PROG_UNAVAIL,
    ]))
}

async fn spawn_authenticated_rpc_proxy(
    internal_port: u16,
    owner_uid: u32,
    authorized_peer_uid: Option<u32>,
    mut shutdown_rx: tokio::sync::watch::Receiver<bool>,
) -> Result<(u16, tokio::task::JoinHandle<()>), String> {
    use tokio::io::AsyncWriteExt;
    use tokio::net::{TcpListener, TcpStream};

    let ext_listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("bind authenticated NFS RPC proxy failed: {e}"))?;
    let ext_port = ext_listener
        .local_addr()
        .map_err(|e| format!("query NFS RPC proxy local_addr failed: {e}"))?
        .port();

    let handle = tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = shutdown_rx.changed() => {
                    if *shutdown_rx.borrow() {
                        break;
                    }
                }
                acc = ext_listener.accept() => {
                    let Ok((ext_stream, _)) = acc else {
                        continue;
                    };
                    let _ = ext_stream.set_nodelay(true);
                    tokio::spawn(async move {
                        let Ok(int_stream) = TcpStream::connect(("127.0.0.1", internal_port)).await else {
                            return;
                        };
                        let _ = int_stream.set_nodelay(true);
                        let (mut ext_read, ext_write) = ext_stream.into_split();
                        let (mut int_read, mut int_write) = int_stream.into_split();
                        let ext_write = Arc::new(tokio::sync::Mutex::new(ext_write));

                        let ext_write_for_replies = Arc::clone(&ext_write);
                        let reply_pump = tokio::spawn(async move {
                            while let Ok(Some(reply_payload)) = read_rpc_record(&mut int_read).await {
                                let framed = encode_rpc_record_bytes(&reply_payload);
                                let mut w = ext_write_for_replies.lock().await;
                                if w.write_all(&framed).await.is_err() || w.flush().await.is_err() {
                                    break;
                                }
                            }
                        });

                        while let Ok(Some(call_payload)) = read_rpc_record(&mut ext_read).await {
                            if let Some(rejection_frame) =
                                filter_onc_rpc_call(&call_payload, owner_uid, authorized_peer_uid)
                            {
                                if rejection_frame.is_empty() {
                                    break;
                                }
                                let mut w = ext_write.lock().await;
                                if w.write_all(&rejection_frame).await.is_err()
                                    || w.flush().await.is_err()
                                {
                                    break;
                                }
                            } else {
                                let framed = encode_rpc_record_bytes(&call_payload);
                                if int_write.write_all(&framed).await.is_err()
                                    || int_write.flush().await.is_err()
                                {
                                    break;
                                }
                            }
                        }

                        reply_pump.abort();
                    });
                }
            }
        }
    });

    Ok((ext_port, handle))
}

pub async fn mount_nfs_macos(
    daemon: Arc<WorkspaceStagingDaemon>,
    auto_sync: AutoSync,
) -> Result<(), String> {
    let mount_window_open = Arc::new(AtomicBool::new(true));
    let secret_export = format!("brainfs-{}", uuid::Uuid::new_v4().simple());
    let owner_uid = unsafe { libc::geteuid() };
    let authorized_peer_uid = daemon.authorized_peer_uid();
    let nfs_fs = LoopbackNfsFs::new(
        Arc::clone(&daemon),
        &secret_export,
        Arc::clone(&mount_window_open),
    );
    let listener = NFSTcpListener::bind("127.0.0.1:0", nfs_fs)
        .await
        .map_err(|e| format!("bind loopback NFSv3 server failed: {e}"))?;
    let internal_port = listener.get_listen_port();

    let mut srv_shutdown = daemon.subscribe_shutdown();
    let srv_handle = tokio::spawn(async move {
        tokio::select! {
            _ = listener.handle_forever() => {}
            _ = async {
                loop {
                    if srv_shutdown.changed().await.is_err() || *srv_shutdown.borrow() {
                        break;
                    }
                }
            } => {}
        }
    });

    let (port, proxy_handle) = spawn_authenticated_rpc_proxy(
        internal_port,
        owner_uid,
        authorized_peer_uid,
        daemon.subscribe_shutdown(),
    )
    .await?;

    // Give the listener + proxy tasks a tick to start accepting connections before mount_nfs connects
    tokio::time::sleep(std::time::Duration::from_millis(25)).await;

    let mount_path = daemon.user_mountpoint.clone();
    let _ = std::fs::set_permissions(&mount_path, std::fs::Permissions::from_mode(0o700));
    let opts = format!(
        "nolocks,vers=3,tcp,rsize=131072,wsize=131072,actimeo=0,port={port},mountport={port}"
    );
    let remote_spec = format!("127.0.0.1:/{secret_export}");
    let out = Command::new("/sbin/mount_nfs")
        .args(["-o", &opts, &remote_spec])
        .arg(&mount_path)
        .output();
    // Always close the one-shot MOUNTPROC3_MNT capability window immediately after mount_nfs finishes
    mount_window_open.store(false, Ordering::SeqCst);
    let out = match out {
        Ok(o) => o,
        Err(e) => {
            proxy_handle.abort();
            srv_handle.abort();
            return Err(format!("invoke /sbin/mount_nfs failed: {e}"));
        }
    };

    if !out.status.success() {
        proxy_handle.abort();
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

    daemon.spawn_background_loops(auto_sync, Some(unmount_hook))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rmdir_of_a_full_directory_answers_notempty_not_io() {
        let code = |errno: i32| map_io_err(std::io::Error::from_raw_os_error(errno)) as u32;
        assert_eq!(code(libc::ENOTEMPTY), nfsstat3::NFS3ERR_NOTEMPTY as u32);
        assert_eq!(code(libc::ENOTDIR), nfsstat3::NFS3ERR_NOTDIR as u32);
        assert_eq!(code(libc::ENOENT), nfsstat3::NFS3ERR_NOENT as u32);
        assert_eq!(code(libc::EACCES), nfsstat3::NFS3ERR_ACCES as u32);
        assert_eq!(code(libc::EIO), nfsstat3::NFS3ERR_IO as u32);
    }

    #[test]
    fn rmdir_of_a_non_empty_directory_answers_notempty() {
        // macOS asks the server only when its cached listing has expired; an NFS3ERR_IO answer
        // there makes `rm -r` and Node's `rmSync` stop with EIO instead of removing the children.
        let dir = std::env::temp_dir().join(format!("brainfs-notempty-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("sub")).expect("create dir");
        let err = std::fs::remove_dir(&dir).expect_err("a non-empty directory must not go");
        let _ = std::fs::remove_dir_all(&dir);
        assert!(matches!(map_io_err(err), nfsstat3::NFS3ERR_NOTEMPTY));
    }

    fn build_auth_unix_call(xid: u32, prog: u32, vers: u32, proc_num: u32, uid: u32) -> Vec<u8> {
        // AUTH_UNIX body: stamp=1, machinename="mac" (len 3 -> padded 4), uid, gid=20, gids_len=0
        let cred_words: [u32; 6] = [1, 3, u32::from_be_bytes(*b"mac\0"), uid, 20, 0];
        let mut words = vec![
            xid,
            RPC_CALL,
            RPC_VERSION_2,
            prog,
            vers,
            proc_num,
            AUTH_FLAVOR_UNIX,
            (cred_words.len() * 4) as u32,
        ];
        words.extend_from_slice(&cred_words);
        // AUTH_NONE verifier + dummy 32-byte fh arg
        words.extend_from_slice(&[0, 0, 32]);
        words.extend_from_slice(&[0u32; 8]);
        let mut payload = Vec::with_capacity(words.len() * 4);
        for w in words {
            payload.extend_from_slice(&w.to_be_bytes());
        }
        payload
    }

    #[test]
    fn onc_rpc_uid_filter_blocks_foreign_uid_and_allows_owner_and_root() {
        // Foreign uid 502 on owner 501 mount:
        // 1. NFSPROC3_ACCESS (4) -> NFS3_OK with access = 0
        let access_call = build_auth_unix_call(0x11, NFS_PROGRAM, NFS_V3, 4, 502);
        let access_rej =
            filter_onc_rpc_call(&access_call, 501, Some(501)).expect("must reject uid 502");
        // Fragment header (4B) + 9 u32s (36B): [xid, REPLY, MSG_ACCEPTED, 0, 0, SUCCESS, NFS3_OK, post_op=0, access=0]
        assert_eq!(access_rej.len(), 4 + 9 * 4);
        assert_eq!(read_be_u32(&access_rej, 4), Some(0x11));
        assert_eq!(read_be_u32(&access_rej, 28), Some(nfsstat3::NFS3_OK as u32));
        assert_eq!(read_be_u32(&access_rej, 36), Some(0));

        // 2. NFSPROC3_READ (6) -> NFS3ERR_ACCES (13) + post_op_attr(0)
        let read_call = build_auth_unix_call(0x22, NFS_PROGRAM, NFS_V3, 6, 502);
        let read_rej =
            filter_onc_rpc_call(&read_call, 501, Some(501)).expect("must reject uid 502 READ");
        assert_eq!(read_rej.len(), 4 + 8 * 4);
        assert_eq!(
            read_be_u32(&read_rej, 28),
            Some(nfsstat3::NFS3ERR_ACCES as u32)
        );

        // 3. NFSPROC3_WRITE (7) -> NFS3ERR_ACCES (13) + wcc_data(0, 0)
        let write_call = build_auth_unix_call(0x33, NFS_PROGRAM, NFS_V3, 7, 502);
        let write_rej =
            filter_onc_rpc_call(&write_call, 501, Some(501)).expect("must reject uid 502 WRITE");
        assert_eq!(write_rej.len(), 4 + 9 * 4);
        assert_eq!(
            read_be_u32(&write_rej, 28),
            Some(nfsstat3::NFS3ERR_ACCES as u32)
        );

        // 4. MOUNTPROC3_MNT (1) -> MNT3ERR_ACCES (13)
        let mnt_call = build_auth_unix_call(0x44, MOUNT_PROGRAM, 3, 1, 502);
        let mnt_rej =
            filter_onc_rpc_call(&mnt_call, 501, Some(501)).expect("must reject uid 502 MNT");
        assert_eq!(read_be_u32(&mnt_rej, 28), Some(13));

        // 5. Authorized owner (501) and root (0) pass through (`None`)
        let owner_call = build_auth_unix_call(0x55, NFS_PROGRAM, NFS_V3, 6, 501);
        assert!(filter_onc_rpc_call(&owner_call, 501, Some(501)).is_none());
        let root_call = build_auth_unix_call(0x66, NFS_PROGRAM, NFS_V3, 6, 0);
        assert!(filter_onc_rpc_call(&root_call, 501, Some(501)).is_none());
    }
}
