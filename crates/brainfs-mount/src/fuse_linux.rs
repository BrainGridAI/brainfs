use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::io::{Read, Seek, SeekFrom, Write};
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use fuser::{
    AccessFlags, BackgroundSession, BsdFileFlags, Config as FuseConfig, Errno, FileAttr,
    FileHandle, FileType, Filesystem, FopenFlags, Generation, INodeNo, LockOwner, MountOption,
    OpenFlags, Owner, RenameFlags, ReplyAttr, ReplyCreate, ReplyData, ReplyDirectory, ReplyEmpty,
    ReplyEntry, ReplyOpen, ReplyStatfs, ReplyWrite, ReplyXattr, Request, Session, SessionACL,
    TimeOrNow, WriteFlags,
};

use crate::XattrReply;
use crate::budget::{OpenSlotPermit, RamReservation};
use crate::sync_watch::{
    AutoSync, ConfinedNodeStat, WorkspaceStagingDaemon, confined_lstat, confined_mkdirat,
    confined_open_dir_fd, confined_openat_file, confined_readdir_entries, confined_readlinkat,
    confined_symlinkat_new, confined_unlinkat, safe_relative_symlink_target,
};

const ROOT_INO: u64 = 1;
/// The longest file name, in bytes, that Linux allows (NAME_MAX).
const NAME_MAX: usize = 255;
const ATTR_TTL: Duration = Duration::ZERO;

struct FuseInodeMap {
    ino_to_rel: BTreeMap<u64, PathBuf>,
    rel_to_ino: BTreeMap<PathBuf, u64>,
    next_ino: AtomicU64,
}

impl FuseInodeMap {
    fn new() -> Self {
        let mut ino_to_rel = BTreeMap::new();
        let mut rel_to_ino = BTreeMap::new();
        ino_to_rel.insert(ROOT_INO, PathBuf::new());
        rel_to_ino.insert(PathBuf::new(), ROOT_INO);
        Self {
            ino_to_rel,
            rel_to_ino,
            next_ino: AtomicU64::new(2),
        }
    }

    fn get_or_assign(&mut self, rel: PathBuf) -> u64 {
        if let Some(&ino) = self.rel_to_ino.get(&rel) {
            return ino;
        }
        let ino = self.next_ino.fetch_add(1, Ordering::SeqCst);
        self.rel_to_ino.insert(rel.clone(), ino);
        self.ino_to_rel.insert(ino, rel);
        ino
    }

    fn rotate_rel(&mut self, rel: &Path) {
        if rel.as_os_str().is_empty() {
            return;
        }
        if let Some(old_ino) = self.rel_to_ino.remove(rel) {
            self.ino_to_rel.remove(&old_ino);
            let fresh = self.next_ino.fetch_add(1, Ordering::SeqCst);
            let owned = rel.to_path_buf();
            self.rel_to_ino.insert(owned.clone(), fresh);
            self.ino_to_rel.insert(fresh, owned);
        }
    }

    fn rel_for(&self, ino: u64) -> Option<PathBuf> {
        self.ino_to_rel.get(&ino).cloned()
    }

    fn remove_rel(&mut self, rel: &Path) {
        if let Some(ino) = self.rel_to_ino.remove(rel) {
            self.ino_to_rel.remove(&ino);
        }
    }

    fn rename_rel(&mut self, from_rel: &Path, to_rel: PathBuf) {
        let doomed_dest: Vec<PathBuf> = self
            .rel_to_ino
            .keys()
            .filter(|k| *k == &to_rel || k.starts_with(&to_rel))
            .cloned()
            .collect();
        for d in doomed_dest {
            if let Some(old_dest) = self.rel_to_ino.remove(&d) {
                self.ino_to_rel.remove(&old_dest);
            }
        }
        let moving: Vec<PathBuf> = self
            .rel_to_ino
            .keys()
            .filter(|k| *k == from_rel || k.starts_with(from_rel))
            .cloned()
            .collect();
        for m in moving {
            if let Some(ino) = self.rel_to_ino.remove(&m) {
                let updated = if m == from_rel {
                    to_rel.clone()
                } else if let Ok(suffix) = m.strip_prefix(from_rel) {
                    to_rel.join(suffix)
                } else {
                    to_rel.clone()
                };
                self.rel_to_ino.insert(updated.clone(), ino);
                self.ino_to_rel.insert(ino, updated);
            }
        }
    }
}

struct OpenFdBacking {
    file: Mutex<std::fs::File>,
    writable_rel: Option<String>,
    /// True once this handle changed the file (a write, a truncate, or a create), so its close
    /// counts as local activity for the background save.
    wrote: AtomicBool,
    /// BFS-51 R4: the first errno a write through this handle met on the staging file. `flush`
    /// and `fsync` report it once, then clear it.
    error: Mutex<Option<i32>>,
    _open_permit: OpenSlotPermit,
    _ram_reservation: Option<RamReservation>,
}

#[derive(Debug)]
pub struct BrainFsLinuxFuse {
    work_dir: PathBuf,
    daemon: Arc<WorkspaceStagingDaemon>,
    inodes: Arc<RwLock<FuseInodeMap>>,
    open_fds: RwLock<BTreeMap<u64, OpenFdBacking>>,
    next_fh: AtomicU64,
    mirror_caller_uid: bool,
}

impl OpenFdBacking {
    /// Keeps the first write error of the handle.
    fn keep_error(&self, e: &std::io::Error) {
        let mut kept = self.error.lock().unwrap_or_else(|p| p.into_inner());
        if kept.is_none() {
            *kept = Some(e.raw_os_error().unwrap_or(libc::EIO));
        }
    }

    /// The kept error, once: a later call on the same handle sees none.
    fn take_error(&self) -> Option<i32> {
        self.error.lock().unwrap_or_else(|p| p.into_inner()).take()
    }
}

/// BFS-51 R4: the rename flags the mount honours. `Ok(true)` is `RENAME_NOREPLACE`; any other
/// flag, a combination or an unknown bit is `EINVAL`, checked before anything changes.
fn rename_noreplace(flags: RenameFlags) -> Result<bool, Errno> {
    match flags.bits() {
        0 => Ok(false),
        b if b == libc::RENAME_NOREPLACE => Ok(true),
        _ => Err(Errno::EINVAL),
    }
}

impl BrainFsLinuxFuse {
    pub fn new(daemon: Arc<WorkspaceStagingDaemon>, mirror_caller_uid: bool) -> Self {
        let inodes = Arc::new(RwLock::new(FuseInodeMap::new()));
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
        Self {
            work_dir: daemon.work_dir.clone(),
            daemon,
            inodes,
            open_fds: RwLock::new(BTreeMap::new()),
            next_fh: AtomicU64::new(1),
            mirror_caller_uid,
        }
    }

    fn check_caller(&self, req: &Request) -> Result<(), Errno> {
        let daemon_euid = unsafe { libc::geteuid() };
        let caller_uid = req.uid().unwrap_or(daemon_euid);
        if caller_uid == daemon_euid
            || caller_uid == 0
            || self.daemon.authorized_peer_uid() == Some(caller_uid)
        {
            Ok(())
        } else {
            Err(Errno::EACCES)
        }
    }

    fn validate_child_name(name: &OsStr) -> Result<&str, Errno> {
        let s = name.to_str().ok_or(Errno::EINVAL)?;
        if s.is_empty()
            || s == "."
            || s == ".."
            || s.contains('/')
            || s.contains('\0')
            || s.starts_with(".brainfs.tmp.")
            || s.starts_with("._")
        {
            return Err(Errno::ENOENT);
        }
        Ok(s)
    }

    fn resolve_ino(&self, ino: INodeNo) -> Result<PathBuf, Errno> {
        let guard = self.inodes.read().unwrap_or_else(|e| e.into_inner());
        let Some(rel) = guard.rel_for(ino.0) else {
            return Err(Errno::ENOENT);
        };
        Ok(rel)
    }

    fn resolve_dir_ino(&self, ino: INodeNo) -> Result<PathBuf, Errno> {
        let rel = self.resolve_ino(ino)?;
        let st = confined_lstat(&self.work_dir, &rel).map_err(io_to_errno)?;
        if st.is_symlink() || !st.is_dir() {
            return Err(Errno::ENOTDIR);
        }
        Ok(rel)
    }

    fn build_attr_from_meta(
        &self,
        req: &Request,
        ino: u64,
        meta: &std::fs::Metadata,
        size_override: Option<u64>,
    ) -> FileAttr {
        let kind = if meta.file_type().is_symlink() {
            FileType::Symlink
        } else if meta.is_dir() {
            FileType::Directory
        } else {
            FileType::RegularFile
        };
        let perm = (meta.permissions().mode() & 0o7777) as u16;
        let mtime = system_time_from_i64(meta.mtime(), meta.mtime_nsec());
        let atime = system_time_from_i64(meta.atime(), meta.atime_nsec());
        let ctime = system_time_from_i64(meta.ctime(), meta.ctime_nsec());
        let (uid, gid) = if self.mirror_caller_uid {
            (req.uid().unwrap_or(0), req.gid().unwrap_or(0))
        } else {
            unsafe { (libc::geteuid(), libc::getegid()) }
        };
        let size = size_override.unwrap_or(meta.len());
        let blocks = if size_override.is_some() {
            size.div_ceil(512)
        } else {
            meta.blocks()
        };
        FileAttr {
            ino: INodeNo(ino),
            size,
            blocks,
            atime,
            mtime,
            ctime,
            crtime: mtime,
            kind,
            perm,
            nlink: if kind == FileType::Directory { 2 } else { 1 },
            uid,
            gid,
            rdev: 0,
            blksize: 4096,
            flags: 0,
        }
    }

    fn build_attr_from_stat(
        &self,
        req: &Request,
        ino: u64,
        st: &ConfinedNodeStat,
        size_override: Option<u64>,
    ) -> FileAttr {
        let kind = if st.is_symlink() {
            FileType::Symlink
        } else if st.is_dir() {
            FileType::Directory
        } else {
            FileType::RegularFile
        };
        let perm = (st.mode & 0o7777) as u16;
        let mtime = system_time_from_i64(st.mtime_sec, st.mtime_nsec);
        let atime = system_time_from_i64(st.atime_sec, st.atime_nsec);
        let ctime = system_time_from_i64(st.ctime_sec, st.ctime_nsec);
        let (uid, gid) = if self.mirror_caller_uid {
            (req.uid().unwrap_or(0), req.gid().unwrap_or(0))
        } else {
            unsafe { (libc::geteuid(), libc::getegid()) }
        };
        let size = size_override.unwrap_or(st.size);
        let blocks = if size_override.is_some() {
            size.div_ceil(512)
        } else {
            st.blocks
        };
        FileAttr {
            ino: INodeNo(ino),
            size,
            blocks,
            atime,
            mtime,
            ctime,
            crtime: mtime,
            kind,
            perm,
            nlink: if kind == FileType::Directory { 2 } else { 1 },
            uid,
            gid,
            rdev: 0,
            blksize: 4096,
            flags: 0,
        }
    }

    fn build_attr(&self, req: &Request, ino: u64, rel: &Path) -> Result<FileAttr, Errno> {
        let st = confined_lstat(&self.work_dir, rel).map_err(io_to_errno)?;
        let size_override = if st.is_file() {
            self.daemon.unhydrated_size(&rel.to_string_lossy())
        } else {
            None
        };
        Ok(self.build_attr_from_stat(req, ino, &st, size_override))
    }
}

impl std::fmt::Debug for FuseInodeMap {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FuseInodeMap").finish()
    }
}

impl std::fmt::Debug for OpenFdBacking {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OpenFdBacking").finish()
    }
}

impl std::fmt::Debug for WorkspaceStagingDaemon {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WorkspaceStagingDaemon")
            .field("workspace_id", &self.workspace_id)
            .finish()
    }
}

fn system_time_from_i64(sec: i64, nsec: i64) -> SystemTime {
    if sec >= 0 {
        UNIX_EPOCH + Duration::new(sec as u64, (nsec.max(0) as u32).min(999_999_999))
    } else {
        UNIX_EPOCH
    }
}

fn io_to_errno(err: std::io::Error) -> Errno {
    if let Some(code) = err.raw_os_error() {
        Errno::from_i32(code)
    } else {
        Errno::EIO
    }
}

impl Filesystem for BrainFsLinuxFuse {
    fn lookup(&self, req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEntry) {
        if let Err(e) = self.check_caller(req) {
            reply.error(e);
            return;
        }
        // POSIX: a name longer than NAME_MAX is ENAMETOOLONG, also when no such file exists, so
        // unlink, rename, rmdir and truncate of it fail as on a local disk (BFS-51 AC5).
        if name.len() > NAME_MAX {
            reply.error(Errno::ENAMETOOLONG);
            return;
        }
        let Ok(clean_name) = Self::validate_child_name(name) else {
            reply.error(Errno::ENOENT);
            return;
        };
        let Ok(parent_rel) = self.resolve_dir_ino(parent) else {
            reply.error(Errno::ENOENT);
            return;
        };
        let child_rel = if parent_rel.as_os_str().is_empty() {
            PathBuf::from(clean_name)
        } else {
            parent_rel.join(clean_name)
        };
        if confined_lstat(&self.work_dir, &child_rel).is_err() {
            reply.error(Errno::ENOENT);
            return;
        }
        let ino = self
            .inodes
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .get_or_assign(child_rel.clone());
        match self.build_attr(req, ino, &child_rel) {
            Ok(attr) => reply.entry(&ATTR_TTL, &attr, Generation(0)),
            Err(e) => reply.error(e),
        }
    }

    fn getattr(&self, req: &Request, ino: INodeNo, fh: Option<FileHandle>, reply: ReplyAttr) {
        if let Err(e) = self.check_caller(req) {
            reply.error(e);
            return;
        }
        if let Some(fh) = fh {
            let fds = self.open_fds.read().unwrap_or_else(|e| e.into_inner());
            if let Some(entry) = fds.get(&fh.0) {
                let f = entry.file.lock().unwrap_or_else(|e| e.into_inner());
                if let Ok(meta) = f.metadata() {
                    let attr = self.build_attr_from_meta(req, ino.0, &meta, None);
                    reply.attr(&ATTR_TTL, &attr);
                    return;
                }
            }
        }
        let Ok(rel) = self.resolve_ino(ino) else {
            reply.error(Errno::ENOENT);
            return;
        };
        match self.build_attr(req, ino.0, &rel) {
            Ok(attr) => reply.attr(&ATTR_TTL, &attr),
            Err(e) => reply.error(e),
        }
    }

    fn setattr(
        &self,
        req: &Request,
        ino: INodeNo,
        mode: Option<u32>,
        _uid: Option<u32>,
        _gid: Option<u32>,
        size: Option<u64>,
        _atime: Option<TimeOrNow>,
        _mtime: Option<TimeOrNow>,
        _ctime: Option<SystemTime>,
        fh: Option<FileHandle>,
        _crtime: Option<SystemTime>,
        _chgtime: Option<SystemTime>,
        _bkuptime: Option<SystemTime>,
        _flags: Option<BsdFileFlags>,
        _kill_suid_gid: bool,
        reply: ReplyAttr,
    ) {
        if let Err(e) = self.check_caller(req) {
            reply.error(e);
            return;
        }
        let Ok(rel) = self.resolve_ino(ino) else {
            reply.error(Errno::ENOENT);
            return;
        };
        let Ok(lstat) = confined_lstat(&self.work_dir, &rel) else {
            reply.error(Errno::ENOENT);
            return;
        };
        if lstat.is_symlink() {
            if size.is_some() {
                reply.error(Errno::EINVAL);
                return;
            }
            let attr = self.build_attr_from_stat(req, ino.0, &lstat, None);
            reply.attr(&ATTR_TTL, &attr);
            return;
        }
        let rel_str = rel.to_string_lossy().to_string();
        if size == Some(0) {
            self.daemon.clear_unhydrated(&rel_str);
        } else if size.is_some()
            && let Err(e) = self.daemon.ensure_hydrated_blocking(&rel_str)
        {
            reply.error(Errno::from_i32(e.os_errno()));
            return;
        }
        let mut handled_via_fh = false;
        if let Some(fh_id) = fh {
            let fds = self.open_fds.read().unwrap_or_else(|e| e.into_inner());
            if let Some(entry) = fds.get(&fh_id.0) {
                let f = entry.file.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(m) = mode
                    && let Err(e) = f.set_permissions(std::fs::Permissions::from_mode(m & 0o7777))
                {
                    reply.error(io_to_errno(e));
                    return;
                }
                if let Some(sz) = size
                    && let Err(e) = f.set_len(sz)
                {
                    reply.error(io_to_errno(e));
                    return;
                }
                if size.is_some() || mode.is_some() {
                    // A truncate or a chmod through the handle is a change: its close starts a
                    // save, as after a write.
                    entry.wrote.store(true, Ordering::SeqCst);
                    self.daemon.note_local_activity();
                }
                handled_via_fh = true;
            }
        }
        if !handled_via_fh {
            if lstat.is_dir() {
                if size.is_some() {
                    reply.error(Errno::EISDIR);
                    return;
                }
                if let Some(m) = mode {
                    match confined_open_dir_fd(&self.work_dir, &rel) {
                        Ok(dir_fd) => {
                            let eff = ((m & 0o777) | 0o700) as libc::mode_t;
                            if unsafe { libc::fchmod(dir_fd.as_raw_fd(), eff) } < 0 {
                                reply.error(io_to_errno(std::io::Error::last_os_error()));
                                return;
                            }
                        }
                        Err(e) => {
                            reply.error(io_to_errno(e));
                            return;
                        }
                    }
                }
            } else if mode.is_some() || size.is_some() {
                let _wg = self.daemon.acquire_write_guard(&rel_str);
                let oflags = if size.is_some() {
                    libc::O_RDWR
                } else {
                    libc::O_RDONLY
                };
                match confined_openat_file(&self.work_dir, &rel, oflags, 0) {
                    Ok(f) => {
                        if let Some(m) = mode
                            && let Err(e) =
                                f.set_permissions(std::fs::Permissions::from_mode(m & 0o7777))
                        {
                            reply.error(io_to_errno(e));
                            return;
                        }
                        if let Some(sz) = size
                            && let Err(e) = f.set_len(sz)
                        {
                            reply.error(io_to_errno(e));
                            return;
                        }
                        self.daemon.note_local_activity();
                    }
                    Err(e) => {
                        reply.error(io_to_errno(e));
                        return;
                    }
                }
            }
        }
        match self.build_attr(req, ino.0, &rel) {
            Ok(attr) => reply.attr(&ATTR_TTL, &attr),
            Err(e) => reply.error(e),
        }
    }

    fn readlink(&self, req: &Request, ino: INodeNo, reply: ReplyData) {
        if let Err(e) = self.check_caller(req) {
            reply.error(e);
            return;
        }
        let Ok(rel) = self.resolve_ino(ino) else {
            reply.error(Errno::ENOENT);
            return;
        };
        match confined_readlinkat(&self.work_dir, &rel) {
            Ok(target) => reply.data(&target),
            Err(e) => reply.error(io_to_errno(e)),
        }
    }

    fn mkdir(
        &self,
        req: &Request,
        parent: INodeNo,
        name: &OsStr,
        mode: u32,
        _umask: u32,
        _owner: Owner,
        reply: ReplyEntry,
    ) {
        if let Err(e) = self.check_caller(req) {
            reply.error(e);
            return;
        }
        let Ok(clean_name) = Self::validate_child_name(name) else {
            reply.error(Errno::EINVAL);
            return;
        };
        let Ok(parent_rel) = self.resolve_dir_ino(parent) else {
            reply.error(Errno::ENOTDIR);
            return;
        };
        let child_rel = if parent_rel.as_os_str().is_empty() {
            PathBuf::from(clean_name)
        } else {
            parent_rel.join(clean_name)
        };
        if let Err(e) = confined_mkdirat(&self.work_dir, &child_rel, (mode & 0o777) | 0o755) {
            reply.error(io_to_errno(e));
            return;
        }
        let ino = self
            .inodes
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .get_or_assign(child_rel.clone());
        match self.build_attr(req, ino, &child_rel) {
            Ok(attr) => reply.entry(&ATTR_TTL, &attr, Generation(0)),
            Err(e) => reply.error(e),
        }
    }

    fn unlink(&self, req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEmpty) {
        if let Err(e) = self.check_caller(req) {
            reply.error(e);
            return;
        }
        let Ok(clean_name) = Self::validate_child_name(name) else {
            reply.error(Errno::ENOENT);
            return;
        };
        let Ok(parent_rel) = self.resolve_dir_ino(parent) else {
            reply.error(Errno::ENOTDIR);
            return;
        };
        let child_rel = if parent_rel.as_os_str().is_empty() {
            PathBuf::from(clean_name)
        } else {
            parent_rel.join(clean_name)
        };
        let child_rel_str = child_rel.to_string_lossy().to_string();
        let _wg = self.daemon.acquire_write_guard(&child_rel_str);
        self.daemon.clear_unhydrated(&child_rel_str);
        if let Err(e) = confined_unlinkat(&self.work_dir, &child_rel, false) {
            reply.error(io_to_errno(e));
            return;
        }
        self.daemon.note_local_activity();
        self.inodes
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .remove_rel(&child_rel);
        reply.ok();
    }

    fn rmdir(&self, req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEmpty) {
        if let Err(e) = self.check_caller(req) {
            reply.error(e);
            return;
        }
        let Ok(clean_name) = Self::validate_child_name(name) else {
            reply.error(Errno::ENOENT);
            return;
        };
        let Ok(parent_rel) = self.resolve_dir_ino(parent) else {
            reply.error(Errno::ENOTDIR);
            return;
        };
        let child_rel = if parent_rel.as_os_str().is_empty() {
            PathBuf::from(clean_name)
        } else {
            parent_rel.join(clean_name)
        };
        if let Err(e) = confined_unlinkat(&self.work_dir, &child_rel, true) {
            reply.error(io_to_errno(e));
            return;
        }
        self.inodes
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .remove_rel(&child_rel);
        reply.ok();
    }

    fn symlink(
        &self,
        req: &Request,
        parent: INodeNo,
        link_name: &OsStr,
        target: &Path,
        _owner: Owner,
        reply: ReplyEntry,
    ) {
        if let Err(e) = self.check_caller(req) {
            reply.error(e);
            return;
        }
        let Ok(clean_name) = Self::validate_child_name(link_name) else {
            reply.error(Errno::EINVAL);
            return;
        };
        let Some(target_str) = target.to_str() else {
            reply.error(Errno::EINVAL);
            return;
        };
        if target_str.starts_with('/') {
            reply.error(Errno::EPERM);
            return;
        }
        let _ns_read = self.daemon.lock_namespace_read();
        let Ok(parent_rel) = self.resolve_dir_ino(parent) else {
            reply.error(Errno::ENOTDIR);
            return;
        };
        let child_rel = if parent_rel.as_os_str().is_empty() {
            PathBuf::from(clean_name)
        } else {
            parent_rel.join(clean_name)
        };
        let Ok(safe_target) =
            safe_relative_symlink_target(&child_rel.to_string_lossy(), target_str)
        else {
            reply.error(Errno::EPERM);
            return;
        };
        let _wg = self
            .daemon
            .acquire_write_guard(&child_rel.to_string_lossy());
        if let Err(e) = confined_symlinkat_new(&self.work_dir, &child_rel, &safe_target) {
            reply.error(io_to_errno(e));
            return;
        }
        drop(_ns_read);
        self.daemon.note_local_activity();
        let ino = self
            .inodes
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .get_or_assign(child_rel.clone());
        match self.build_attr(req, ino, &child_rel) {
            Ok(attr) => reply.entry(&ATTR_TTL, &attr, Generation(0)),
            Err(e) => reply.error(e),
        }
    }

    fn rename(
        &self,
        req: &Request,
        parent: INodeNo,
        name: &OsStr,
        newparent: INodeNo,
        newname: &OsStr,
        flags: RenameFlags,
        _owner: Option<Owner>,
        reply: ReplyEmpty,
    ) {
        if let Err(e) = self.check_caller(req) {
            reply.error(e);
            return;
        }
        let noreplace = match rename_noreplace(flags) {
            Ok(n) => n,
            Err(e) => {
                reply.error(e);
                return;
            }
        };
        let Ok(clean_name) = Self::validate_child_name(name) else {
            reply.error(Errno::EINVAL);
            return;
        };
        let Ok(clean_newname) = Self::validate_child_name(newname) else {
            reply.error(Errno::EINVAL);
            return;
        };
        let Ok(from_dir_rel) = self.resolve_dir_ino(parent) else {
            reply.error(Errno::ENOTDIR);
            return;
        };
        let Ok(to_dir_rel) = self.resolve_dir_ino(newparent) else {
            reply.error(Errno::ENOTDIR);
            return;
        };
        let from_rel = if from_dir_rel.as_os_str().is_empty() {
            PathBuf::from(clean_name)
        } else {
            from_dir_rel.join(clean_name)
        };
        let to_rel = if to_dir_rel.as_os_str().is_empty() {
            PathBuf::from(clean_newname)
        } else {
            to_dir_rel.join(clean_newname)
        };
        let from_str = from_rel.to_string_lossy().to_string();
        let to_str = to_rel.to_string_lossy().to_string();
        let Ok(from_st) = confined_lstat(&self.work_dir, &from_rel) else {
            reply.error(Errno::ENOENT);
            return;
        };
        if !from_st.is_symlink()
            && !from_st.is_dir()
            && let Err(e) = self.daemon.ensure_hydrated_blocking(&from_str)
        {
            reply.error(Errno::from_i32(e.os_errno()));
            return;
        }
        if let Err(e) = self
            .daemon
            .rename_staging_with_unhydrated(&from_str, &to_str, noreplace)
        {
            reply.error(io_to_errno(e));
            return;
        }
        self.inodes
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .rename_rel(&from_rel, to_rel);
        reply.ok();
    }

    fn open(
        &self,
        req: &Request,
        ino: INodeNo,
        flags: OpenFlags,
        _kill_suid_gid: bool,
        reply: ReplyOpen,
    ) {
        if let Err(e) = self.check_caller(req) {
            reply.error(e);
            return;
        }
        let Ok(rel) = self.resolve_ino(ino) else {
            reply.error(Errno::ENOENT);
            return;
        };
        let Ok(lstat) = confined_lstat(&self.work_dir, &rel) else {
            reply.error(Errno::ENOENT);
            return;
        };
        if lstat.is_symlink() {
            reply.error(Errno::ELOOP);
            return;
        }
        let open_permit = match self.daemon.core.budget().acquire_open_slot() {
            Ok(p) => p,
            Err(e) => {
                reply.error(Errno::from_i32(e.os_errno()));
                return;
            }
        };

        let raw_flags = flags.0;
        let acc = raw_flags & libc::O_ACCMODE;
        let want_write = acc == libc::O_WRONLY || acc == libc::O_RDWR;
        let truncate = (raw_flags & libc::O_TRUNC) != 0;

        let rel_plain = rel.to_string_lossy().to_string();
        if want_write && truncate {
            self.daemon.clear_unhydrated(&rel_plain);
        } else if let Err(e) = self.daemon.ensure_hydrated_blocking(&rel_plain) {
            reply.error(Errno::from_i32(e.os_errno()));
            return;
        }

        // The handle id is taken before the writer count, so the count follows this handle
        // across a rename of the file or of a parent directory.
        let fh = self.next_fh.fetch_add(1, Ordering::SeqCst);
        let writable_rel = if want_write {
            self.daemon.inc_open_write_handle(fh, &rel_plain);
            Some(rel_plain.clone())
        } else {
            None
        };

        let mut oflags = if !want_write {
            libc::O_RDONLY
        } else if acc == libc::O_WRONLY {
            libc::O_WRONLY
        } else {
            libc::O_RDWR
        };
        if want_write && truncate {
            oflags |= libc::O_TRUNC;
        }

        let file = match confined_openat_file(&self.work_dir, &rel, oflags, 0) {
            Ok(f) => f,
            Err(e) => {
                if writable_rel.is_some() {
                    self.daemon.dec_open_write_handle(fh);
                }
                reply.error(io_to_errno(e));
                return;
            }
        };

        if want_write && truncate {
            self.daemon.note_local_activity();
        }

        let rel_str = format!("/{}", rel_plain);
        let is_proj = self.daemon.lookup_projected_tool(&rel_str).is_some();
        let ram_reservation = None;

        let fopen_flags = if is_proj {
            FopenFlags::FOPEN_DIRECT_IO
        } else if !want_write {
            FopenFlags::FOPEN_KEEP_CACHE
        } else {
            FopenFlags::empty()
        };
        self.open_fds
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                fh,
                OpenFdBacking {
                    file: Mutex::new(file),
                    writable_rel,
                    wrote: AtomicBool::new(want_write && truncate),
                    error: Mutex::new(None),
                    _open_permit: open_permit,
                    _ram_reservation: ram_reservation,
                },
            );
        reply.opened(FileHandle(fh), fopen_flags);
    }

    fn create(
        &self,
        req: &Request,
        parent: INodeNo,
        name: &OsStr,
        mode: u32,
        _umask: u32,
        flags: i32,
        _kill_suid_gid: bool,
        _owner: Owner,
        reply: ReplyCreate,
    ) {
        if let Err(e) = self.check_caller(req) {
            reply.error(e);
            return;
        }
        let Ok(clean_name) = Self::validate_child_name(name) else {
            reply.error(Errno::EINVAL);
            return;
        };
        let Ok(parent_rel) = self.resolve_dir_ino(parent) else {
            reply.error(Errno::ENOTDIR);
            return;
        };
        let open_permit = match self.daemon.core.budget().acquire_open_slot() {
            Ok(p) => p,
            Err(e) => {
                reply.error(Errno::from_i32(e.os_errno()));
                return;
            }
        };
        let child_rel = if parent_rel.as_os_str().is_empty() {
            PathBuf::from(clean_name)
        } else {
            parent_rel.join(clean_name)
        };

        let excl = (flags & libc::O_EXCL) != 0;
        let trunc = (flags & libc::O_TRUNC) != 0;
        let child_rel_str = child_rel.to_string_lossy().to_string();
        if trunc || excl {
            self.daemon.clear_unhydrated(&child_rel_str);
        } else if let Err(e) = self.daemon.ensure_hydrated_blocking(&child_rel_str) {
            reply.error(Errno::from_i32(e.os_errno()));
            return;
        }

        let rel_plain_create = child_rel_str.clone();
        let fh = self.next_fh.fetch_add(1, Ordering::SeqCst);
        self.daemon.inc_open_write_handle(fh, &rel_plain_create);

        let mut oflags = libc::O_RDWR | libc::O_CREAT;
        if excl {
            oflags |= libc::O_EXCL;
        } else if trunc {
            oflags |= libc::O_TRUNC;
        }

        let eff_mode = (mode & 0o777) | 0o644;
        let file = match confined_openat_file(&self.work_dir, &child_rel, oflags, eff_mode) {
            Ok(f) => f,
            Err(e) => {
                self.daemon.dec_open_write_handle(fh);
                reply.error(io_to_errno(e));
                return;
            }
        };
        let _ = file.set_permissions(std::fs::Permissions::from_mode(eff_mode));

        let ino = self
            .inodes
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .get_or_assign(child_rel.clone());
        let attr = match self.build_attr(req, ino, &child_rel) {
            Ok(a) => a,
            Err(e) => {
                self.daemon.dec_open_write_handle(fh);
                reply.error(e);
                return;
            }
        };

        self.daemon.note_local_activity();
        self.open_fds
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                fh,
                OpenFdBacking {
                    file: Mutex::new(file),
                    writable_rel: Some(rel_plain_create),
                    wrote: AtomicBool::new(true),
                    error: Mutex::new(None),
                    _open_permit: open_permit,
                    _ram_reservation: None,
                },
            );
        reply.created(
            &ATTR_TTL,
            &attr,
            Generation(0),
            FileHandle(fh),
            FopenFlags::empty(),
        );
    }

    fn read(
        &self,
        req: &Request,
        ino: INodeNo,
        fh: FileHandle,
        offset: u64,
        size: u32,
        _flags: OpenFlags,
        _lock_owner: Option<LockOwner>,
        reply: ReplyData,
    ) {
        if let Err(e) = self.check_caller(req) {
            reply.error(e);
            return;
        }
        let fds = self.open_fds.read().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = fds.get(&fh.0) {
            let mut f = entry.file.lock().unwrap_or_else(|e| e.into_inner());
            if let Err(e) = f.seek(SeekFrom::Start(offset)) {
                reply.error(io_to_errno(e));
                return;
            }
            let mut buf = vec![0u8; size as usize];
            match f.read(&mut buf) {
                Ok(n) => {
                    buf.truncate(n);
                    reply.data(&buf);
                }
                Err(e) => reply.error(io_to_errno(e)),
            }
            return;
        }
        drop(fds);

        let Ok(rel) = self.resolve_ino(ino) else {
            reply.error(Errno::ENOENT);
            return;
        };
        if let Err(e) = self.daemon.ensure_hydrated_blocking(&rel.to_string_lossy()) {
            reply.error(Errno::from_i32(e.os_errno()));
            return;
        }
        match confined_openat_file(&self.work_dir, &rel, libc::O_RDONLY, 0) {
            Ok(mut f) => {
                if let Err(e) = f.seek(SeekFrom::Start(offset)) {
                    reply.error(io_to_errno(e));
                    return;
                }
                let mut buf = vec![0u8; size as usize];
                match f.read(&mut buf) {
                    Ok(n) => {
                        buf.truncate(n);
                        reply.data(&buf);
                    }
                    Err(e) => reply.error(io_to_errno(e)),
                }
            }
            Err(e) => reply.error(io_to_errno(e)),
        }
    }

    fn write(
        &self,
        req: &Request,
        ino: INodeNo,
        fh: FileHandle,
        offset: u64,
        data: &[u8],
        _write_flags: WriteFlags,
        _flags: OpenFlags,
        _lock_owner: Option<LockOwner>,
        reply: ReplyWrite,
    ) {
        if let Err(e) = self.check_caller(req) {
            reply.error(e);
            return;
        }
        let fds = self.open_fds.read().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = fds.get(&fh.0) {
            let mut f = entry.file.lock().unwrap_or_else(|e| e.into_inner());
            if let Err(e) = f.seek(SeekFrom::Start(offset)) {
                entry.keep_error(&e);
                reply.error(io_to_errno(e));
                return;
            }
            if let Err(e) = f.write_all(data) {
                entry.keep_error(&e);
                reply.error(io_to_errno(e));
                return;
            }
            entry.wrote.store(true, Ordering::SeqCst);
            self.daemon.note_local_activity();
            reply.written(data.len() as u32);
            return;
        }
        drop(fds);

        let Ok(rel) = self.resolve_ino(ino) else {
            reply.error(Errno::ENOENT);
            return;
        };
        let rel_str = rel.to_string_lossy().to_string();
        if let Err(e) = self.daemon.ensure_hydrated_blocking(&rel_str) {
            reply.error(Errno::from_i32(e.os_errno()));
            return;
        }
        let _wg = self.daemon.acquire_write_guard(&rel_str);
        match confined_openat_file(&self.work_dir, &rel, libc::O_WRONLY, 0) {
            Ok(mut f) => {
                if let Err(e) = f.seek(SeekFrom::Start(offset)) {
                    reply.error(io_to_errno(e));
                    return;
                }
                if let Err(e) = f.write_all(data) {
                    reply.error(io_to_errno(e));
                    return;
                }
                self.daemon.note_local_activity();
                reply.written(data.len() as u32);
            }
            Err(e) => reply.error(io_to_errno(e)),
        }
    }

    fn flush(
        &self,
        _req: &Request,
        _ino: INodeNo,
        fh: FileHandle,
        _lock_owner: LockOwner,
        reply: ReplyEmpty,
    ) {
        // BFS-51 R4: the first error of the handle reaches the caller once. Neither flush nor
        // fsync commits to Postgres: `brainfs flush` is the barrier.
        let fds = self.open_fds.read().unwrap_or_else(|e| e.into_inner());
        let Some(entry) = fds.get(&fh.0) else {
            reply.error(Errno::EBADF);
            return;
        };
        let flushed = entry.file.lock().unwrap_or_else(|e| e.into_inner()).flush();
        if let Err(e) = &flushed {
            entry.keep_error(e);
        }
        match entry.take_error() {
            Some(errno) => reply.error(Errno::from_i32(errno)),
            None => reply.ok(),
        }
    }

    fn fsync(
        &self,
        _req: &Request,
        _ino: INodeNo,
        fh: FileHandle,
        datasync: bool,
        reply: ReplyEmpty,
    ) {
        let fds = self.open_fds.read().unwrap_or_else(|e| e.into_inner());
        let Some(entry) = fds.get(&fh.0) else {
            reply.error(Errno::EBADF);
            return;
        };
        let synced = {
            let f = entry.file.lock().unwrap_or_else(|e| e.into_inner());
            if datasync {
                f.sync_data()
            } else {
                f.sync_all()
            }
        };
        if let Err(e) = &synced {
            entry.keep_error(e);
        }
        match entry.take_error() {
            Some(errno) => reply.error(Errno::from_i32(errno)),
            None => reply.ok(),
        }
    }

    fn fsyncdir(
        &self,
        _req: &Request,
        _ino: INodeNo,
        _fh: FileHandle,
        _datasync: bool,
        reply: ReplyEmpty,
    ) {
        reply.ok();
    }

    fn release(
        &self,
        _req: &Request,
        _ino: INodeNo,
        fh: FileHandle,
        _flags: OpenFlags,
        _lock_owner: Option<LockOwner>,
        _flush: bool,
        reply: ReplyEmpty,
    ) {
        if let Some(removed) = self
            .open_fds
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&fh.0)
            && removed.writable_rel.is_some()
        {
            self.daemon.dec_open_write_handle(fh.0);
            // The close of a handle that changed the file starts the quiet period; a handle that
            // was opened for writing and closed with no write changes nothing.
            if removed.wrote.load(Ordering::SeqCst) {
                self.daemon.note_local_activity();
            }
        }
        reply.ok();
    }

    fn readdir(
        &self,
        req: &Request,
        ino: INodeNo,
        _fh: FileHandle,
        offset: u64,
        mut reply: ReplyDirectory,
    ) {
        if let Err(e) = self.check_caller(req) {
            reply.error(e);
            return;
        }
        let Ok(dir_rel) = self.resolve_dir_ino(ino) else {
            reply.error(Errno::ENOTDIR);
            return;
        };
        let Ok(raw_entries) = confined_readdir_entries(&self.work_dir, &dir_rel) else {
            reply.error(Errno::ENOENT);
            return;
        };

        let parent_ino = {
            let mut guard = self.inodes.write().unwrap_or_else(|e| e.into_inner());
            let parent_rel = dir_rel.parent().map(Path::to_path_buf).unwrap_or_default();
            guard.get_or_assign(parent_rel)
        };
        let mut items: Vec<(u64, FileType, String)> = vec![
            (ino.0, FileType::Directory, ".".to_string()),
            (parent_ino, FileType::Directory, "..".to_string()),
        ];

        {
            let mut guard = self.inodes.write().unwrap_or_else(|e| e.into_inner());
            for (name, st) in raw_entries {
                if name.starts_with(".brainfs.tmp.") || name.starts_with("._") {
                    continue;
                }
                let child_rel = if dir_rel.as_os_str().is_empty() {
                    PathBuf::from(&name)
                } else {
                    dir_rel.join(&name)
                };
                let ft = if (st.st_mode & libc::S_IFMT) == libc::S_IFLNK {
                    FileType::Symlink
                } else if (st.st_mode & libc::S_IFMT) == libc::S_IFDIR {
                    FileType::Directory
                } else {
                    FileType::RegularFile
                };
                let child_ino = guard.get_or_assign(child_rel);
                items.push((child_ino, ft, name));
            }
        }

        for (idx, (child_ino, ft, name)) in items.into_iter().enumerate().skip(offset as usize) {
            if reply.add(INodeNo(child_ino), (idx + 1) as u64, ft, name) {
                break;
            }
        }
        reply.ok();
    }

    fn access(&self, req: &Request, _ino: INodeNo, _mask: AccessFlags, reply: ReplyEmpty) {
        if let Err(e) = self.check_caller(req) {
            reply.error(e);
            return;
        }
        reply.ok();
    }

    fn statfs(&self, req: &Request, _ino: INodeNo, reply: ReplyStatfs) {
        if let Err(e) = self.check_caller(req) {
            reply.error(e);
            return;
        }
        reply.statfs(
            1_000_000, 500_000, 500_000, 1_000_000, 500_000, 4096, 255, 0,
        );
    }

    fn listxattr(&self, req: &Request, ino: INodeNo, size: u32, reply: ReplyXattr) {
        if let Err(e) = self.check_caller(req) {
            reply.error(e);
            return;
        }
        let Ok(rel) = self.resolve_ino(ino) else {
            reply.error(Errno::ENOENT);
            return;
        };
        let rel_str = rel.to_string_lossy().to_string();
        match self.daemon.core.listxattr(&rel_str, size as usize) {
            Ok(XattrReply::Size(n)) => reply.size(n as u32),
            Ok(XattrReply::Data(b)) => reply.data(&b),
            Err(e) => reply.error(Errno::from_i32(e.os_errno())),
        }
    }

    fn getxattr(&self, req: &Request, ino: INodeNo, name: &OsStr, size: u32, reply: ReplyXattr) {
        if let Err(e) = self.check_caller(req) {
            reply.error(e);
            return;
        }
        let Ok(rel) = self.resolve_ino(ino) else {
            reply.error(Errno::ENOENT);
            return;
        };
        let Some(attr_name) = name.to_str() else {
            reply.error(Errno::EINVAL);
            return;
        };
        let rel_str = rel.to_string_lossy().to_string();
        match self
            .daemon
            .getxattr_live(&rel_str, attr_name, size as usize)
        {
            Ok(XattrReply::Size(n)) => reply.size(n as u32),
            Ok(XattrReply::Data(b)) => reply.data(&b),
            Err(e) => reply.error(Errno::from_i32(e.os_errno())),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FuseMountFailureKind {
    MissingDevice,
    PermissionDenied,
    Unsupported,
    Other,
}

pub struct FuseMountError {
    pub kind: FuseMountFailureKind,
    pub message: String,
}

pub fn mount_fuse_linux(
    daemon: Arc<WorkspaceStagingDaemon>,
    in_userns: bool,
    auto_sync: AutoSync,
) -> Result<(), FuseMountError> {
    if !Path::new("/dev/fuse").exists() {
        return Err(FuseMountError {
            kind: FuseMountFailureKind::MissingDevice,
            message: "/dev/fuse is absent (ENOENT)".to_string(),
        });
    }

    let is_real_root = !in_userns && unsafe { libc::geteuid() } == 0;
    let needs_other_uid = is_real_root && daemon.authorized_peer_uid().is_some_and(|u| u != 0);
    let mut cfg = FuseConfig::default();
    cfg.n_threads = Some(16);
    cfg.mount_options = vec![
        MountOption::FSName("brainfs".to_string()),
        MountOption::RW,
        MountOption::Exec,
        MountOption::NoSuid,
        MountOption::NoDev,
    ];
    cfg.acl = if needs_other_uid {
        SessionACL::All
    } else {
        SessionACL::Owner
    };

    let fs = BrainFsLinuxFuse::new(Arc::clone(&daemon), is_real_root);
    let session = Session::new(fs, &daemon.user_mountpoint, &cfg).map_err(|err| {
        let raw = err.raw_os_error().unwrap_or(0);
        let msg = err.to_string();
        let kind = if raw == libc::ENOENT || raw == libc::ENODEV {
            FuseMountFailureKind::MissingDevice
        } else if raw == libc::EPERM
            || raw == libc::EACCES
            || msg.contains("Operation not permitted")
            || msg.contains("Permission denied")
            || msg.contains("fusermount")
        {
            FuseMountFailureKind::PermissionDenied
        } else if raw == libc::ENOSYS {
            FuseMountFailureKind::Unsupported
        } else {
            FuseMountFailureKind::Other
        };
        FuseMountError {
            kind,
            message: format!("FUSE mount failed (errno={raw}): {msg}"),
        }
    })?;

    let bg: BackgroundSession = session.spawn().map_err(|err| FuseMountError {
        kind: FuseMountFailureKind::Other,
        message: format!("spawn FUSE background session failed: {err}"),
    })?;

    let bg_holder = Arc::new(Mutex::new(Some(bg)));
    let mp_for_unmount = daemon.user_mountpoint.clone();
    let bg_for_hook = Arc::clone(&bg_holder);
    let unmount_hook = Arc::new(move || {
        if let Some(session) = bg_for_hook.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = session.umount_and_join();
        }
        let c_mp = std::ffi::CString::new(mp_for_unmount.as_os_str().as_bytes()).ok();
        if let Some(c) = c_mp {
            unsafe {
                libc::umount2(c.as_ptr(), libc::MNT_DETACH);
            }
        }
    });

    daemon
        .spawn_background_loops(auto_sync, Some(unmount_hook))
        .map_err(|e| FuseMountError {
            kind: FuseMountFailureKind::Other,
            message: e,
        })?;

    Ok(())
}

/// Must be called from a single-threaded process BEFORE starting Tokio worker threads!
pub fn enter_user_and_mount_namespace() -> Result<(), String> {
    let orig_uid = unsafe { libc::geteuid() };
    let orig_gid = unsafe { libc::getegid() };

    let rc = unsafe { libc::unshare(libc::CLONE_NEWUSER | libc::CLONE_NEWNS) };
    if rc != 0 {
        let err = std::io::Error::last_os_error();
        return Err(format!(
            "unshare(CLONE_NEWUSER | CLONE_NEWNS) failed: {err}"
        ));
    }

    let _ = std::fs::write("/proc/self/setgroups", b"deny\n");
    std::fs::write("/proc/self/uid_map", format!("0 {orig_uid} 1\n"))
        .map_err(|e| format!("write /proc/self/uid_map failed: {e}"))?;
    std::fs::write("/proc/self/gid_map", format!("0 {orig_gid} 1\n"))
        .map_err(|e| format!("write /proc/self/gid_map failed: {e}"))?;
    Ok(())
}
