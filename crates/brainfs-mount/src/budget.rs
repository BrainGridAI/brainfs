use std::sync::Arc;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MountBudgetConfig {
    pub max_open_files: usize,
    pub max_ram_bytes: u64,
    pub max_cache_bytes: u64,
    pub max_inflight_fetches: usize,
}

impl Default for MountBudgetConfig {
    fn default() -> Self {
        Self {
            max_open_files: 4096,
            max_ram_bytes: 256 * 1024 * 1024,
            max_cache_bytes: 2 * 1024 * 1024 * 1024,
            max_inflight_fetches: 32,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum MountErrno {
    #[error("EMFILE: open file handle budget exhausted")]
    Emfile,
    #[error("ENOSPC: non-evictable RAM or cache byte budget exhausted")]
    Enospc,
    #[error("EAGAIN: concurrent inflight fetch budget exhausted")]
    Eagain,
    #[error("ENOENT: no such file or directory")]
    Enoent,
    #[error("EEXIST: file already exists")]
    Eexist,
    #[error("EACCES: permission denied")]
    Eacces,
    #[error("EPERM: operation not permitted")]
    Eperm,
    #[error("ERANGE: caller buffer too small for extended attribute")]
    Erange,
    #[error("E2BIG: extended attribute exceeds K4 (65536 bytes)")]
    E2big,
    #[error("ENOTDIR: not a directory")]
    Enotdir,
    #[error("EISDIR: is a directory")]
    Eisdir,
    #[error("ENODATA: extended attribute not found")]
    Enodata,
    #[error("EINVAL: invalid argument")]
    Einval,
    #[error("EIO: input/output error")]
    Eio,
}

impl MountErrno {
    pub fn code(&self) -> &'static str {
        match self {
            Self::Emfile => "EMFILE",
            Self::Enospc => "ENOSPC",
            Self::Eagain => "EAGAIN",
            Self::Enoent => "ENOENT",
            Self::Eexist => "EEXIST",
            Self::Eacces => "EACCES",
            Self::Eperm => "EPERM",
            Self::Erange => "ERANGE",
            Self::E2big => "E2BIG",
            Self::Enotdir => "ENOTDIR",
            Self::Eisdir => "EISDIR",
            Self::Enodata => "ENODATA",
            Self::Einval => "EINVAL",
            Self::Eio => "EIO",
        }
    }

    pub fn os_errno(&self) -> i32 {
        match self {
            Self::Emfile => libc::EMFILE,
            Self::Enospc => libc::ENOSPC,
            Self::Eagain => libc::EAGAIN,
            Self::Enoent => libc::ENOENT,
            Self::Eexist => libc::EEXIST,
            Self::Eacces => libc::EACCES,
            Self::Eperm => libc::EPERM,
            Self::Erange => libc::ERANGE,
            Self::E2big => libc::E2BIG,
            Self::Enotdir => libc::ENOTDIR,
            Self::Eisdir => libc::EISDIR,
            #[cfg(target_os = "macos")]
            Self::Enodata => libc::ENOATTR,
            #[cfg(not(target_os = "macos"))]
            Self::Enodata => libc::ENODATA,
            Self::Einval => libc::EINVAL,
            Self::Eio => libc::EIO,
        }
    }
}

#[derive(Debug)]
pub struct MountBudgetTracker {
    cfg: MountBudgetConfig,
    open_files: AtomicUsize,
    pinned_ram_bytes: AtomicU64,
    inflight_fetches: AtomicUsize,
}

impl MountBudgetTracker {
    pub fn new(cfg: MountBudgetConfig) -> Arc<Self> {
        Arc::new(Self {
            cfg,
            open_files: AtomicUsize::new(0),
            pinned_ram_bytes: AtomicU64::new(0),
            inflight_fetches: AtomicUsize::new(0),
        })
    }

    pub fn config(&self) -> MountBudgetConfig {
        self.cfg
    }

    pub fn open_files(&self) -> usize {
        self.open_files.load(Ordering::SeqCst)
    }

    pub fn pinned_ram_bytes(&self) -> u64 {
        self.pinned_ram_bytes.load(Ordering::SeqCst)
    }

    pub fn inflight_fetches(&self) -> usize {
        self.inflight_fetches.load(Ordering::SeqCst)
    }

    pub fn acquire_open_slot(self: &Arc<Self>) -> Result<OpenSlotPermit, MountErrno> {
        loop {
            let cur = self.open_files.load(Ordering::SeqCst);
            if cur >= self.cfg.max_open_files {
                return Err(MountErrno::Emfile);
            }
            if self
                .open_files
                .compare_exchange(cur, cur + 1, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
            {
                return Ok(OpenSlotPermit {
                    tracker: Arc::clone(self),
                });
            }
        }
    }

    pub fn reserve_ram_bytes(self: &Arc<Self>, bytes: u64) -> Result<RamReservation, MountErrno> {
        loop {
            let cur = self.pinned_ram_bytes.load(Ordering::SeqCst);
            let Some(next) = cur.checked_add(bytes) else {
                return Err(MountErrno::Enospc);
            };
            if next > self.cfg.max_ram_bytes {
                return Err(MountErrno::Enospc);
            }
            if self
                .pinned_ram_bytes
                .compare_exchange(cur, next, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
            {
                return Ok(RamReservation {
                    tracker: Arc::clone(self),
                    bytes,
                });
            }
        }
    }

    pub fn resize_ram_reservation(
        self: &Arc<Self>,
        reservation: &mut RamReservation,
        new_bytes: u64,
    ) -> Result<(), MountErrno> {
        if new_bytes == reservation.bytes {
            return Ok(());
        }
        if new_bytes < reservation.bytes {
            let delta = reservation.bytes - new_bytes;
            self.pinned_ram_bytes.fetch_sub(delta, Ordering::SeqCst);
            reservation.bytes = new_bytes;
            return Ok(());
        }
        let add = new_bytes - reservation.bytes;
        loop {
            let cur = self.pinned_ram_bytes.load(Ordering::SeqCst);
            let Some(next) = cur.checked_add(add) else {
                return Err(MountErrno::Enospc);
            };
            if next > self.cfg.max_ram_bytes {
                return Err(MountErrno::Enospc);
            }
            if self
                .pinned_ram_bytes
                .compare_exchange(cur, next, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
            {
                reservation.bytes = new_bytes;
                return Ok(());
            }
        }
    }

    pub fn acquire_inflight_fetch(self: &Arc<Self>) -> Result<InflightFetchPermit, MountErrno> {
        loop {
            let cur = self.inflight_fetches.load(Ordering::SeqCst);
            if cur >= self.cfg.max_inflight_fetches {
                return Err(MountErrno::Eagain);
            }
            if self
                .inflight_fetches
                .compare_exchange(cur, cur + 1, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
            {
                return Ok(InflightFetchPermit {
                    tracker: Arc::clone(self),
                });
            }
        }
    }
}

#[derive(Debug)]
pub struct OpenSlotPermit {
    tracker: Arc<MountBudgetTracker>,
}

impl Drop for OpenSlotPermit {
    fn drop(&mut self) {
        self.tracker.open_files.fetch_sub(1, Ordering::SeqCst);
    }
}

#[derive(Debug)]
pub struct RamReservation {
    tracker: Arc<MountBudgetTracker>,
    bytes: u64,
}

impl RamReservation {
    pub fn bytes(&self) -> u64 {
        self.bytes
    }
}

impl Drop for RamReservation {
    fn drop(&mut self) {
        if self.bytes > 0 {
            self.tracker
                .pinned_ram_bytes
                .fetch_sub(self.bytes, Ordering::SeqCst);
        }
    }
}

#[derive(Debug)]
pub struct InflightFetchPermit {
    tracker: Arc<MountBudgetTracker>,
}

impl Drop for InflightFetchPermit {
    fn drop(&mut self) {
        self.tracker.inflight_fetches.fetch_sub(1, Ordering::SeqCst);
    }
}
