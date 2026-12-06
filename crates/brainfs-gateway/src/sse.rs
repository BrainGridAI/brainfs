use std::convert::Infallible;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use brainfs_core::history::CommitEvent;
use brainfs_core::store::BrainFsStore;
use brainfs_core::vfs::{AccessPolicy, to_abs_path};
use bytes::Bytes;
use futures_util::{Stream, stream};
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitSignal {
    pub workspace_id: String,
    pub commit_id: i64,
}

#[derive(Clone)]
pub struct CommitBroadcaster {
    tx: broadcast::Sender<CommitSignal>,
}

impl Default for CommitBroadcaster {
    fn default() -> Self {
        Self::new()
    }
}

impl CommitBroadcaster {
    pub fn new() -> Self {
        let (tx, _) = broadcast::channel(1024);
        Self { tx }
    }

    pub fn notify_commit(&self, workspace_id: impl Into<String>, commit_id: i64) {
        let _ = self.tx.send(CommitSignal {
            workspace_id: workspace_id.into(),
            commit_id,
        });
    }

    pub fn subscribe(&self) -> broadcast::Receiver<CommitSignal> {
        self.tx.subscribe()
    }
}

pub type SseByteStream = Pin<Box<dyn Stream<Item = Result<Bytes, Infallible>> + Send>>;

struct SseState {
    store: Arc<dyn BrainFsStore>,
    rx: broadcast::Receiver<CommitSignal>,
    workspace_id: String,
    session_id: String,
    token_exp: i64,
    now_fn: Arc<dyn Fn() -> i64 + Send + Sync>,
    policy: AccessPolicy,
    cursor: i64,
    sent_connected_banner: bool,
    pending_frames: std::collections::VecDeque<Bytes>,
}

pub struct SseStreamParams {
    pub store: Arc<dyn BrainFsStore>,
    pub workspace_id: String,
    pub session_id: String,
    pub token_exp: i64,
    pub now_fn: Arc<dyn Fn() -> i64 + Send + Sync>,
    pub policy: AccessPolicy,
    pub since_commit_id: i64,
}

pub fn build_sse_commit_stream(
    broadcaster: &CommitBroadcaster,
    params: SseStreamParams,
) -> SseByteStream {
    // Subscribe BEFORE running the initial `commits_since` replay so commits that
    // land concurrently with replay cannot fall into a gap.
    let rx = broadcaster.subscribe();
    let initial = SseState {
        store: params.store,
        rx,
        workspace_id: params.workspace_id,
        session_id: params.session_id,
        token_exp: params.token_exp,
        now_fn: params.now_fn,
        policy: params.policy,
        cursor: params.since_commit_id.max(0),
        sent_connected_banner: false,
        pending_frames: std::collections::VecDeque::new(),
    };

    Box::pin(stream::unfold(initial, |mut st| async move {
        loop {
            if !is_session_still_active(&st).await {
                return None;
            }

            if !st.sent_connected_banner {
                st.sent_connected_banner = true;
                if st.cursor > 0
                    && let Ok(Some(ws)) = st.store.get_workspace(&st.workspace_id).await
                    && st.cursor <= ws.pruned_through_commit_id
                {
                    st.cursor = ws.head_commit_id;
                    let resync_frame = format!(
                        "event: resync\ndata: {{\"headCommitId\":{}}}\n\n",
                        ws.head_commit_id
                    );
                    st.pending_frames.push_back(Bytes::from(resync_frame));
                } else {
                    enqueue_missed_commits(&mut st).await;
                }
                let banner = format!(
                    ": connected workspace={} cursor={}\n\n",
                    st.workspace_id, st.cursor
                );
                return Some((Ok(Bytes::from(banner)), st));
            }

            if let Some(frame) = st.pending_frames.pop_front() {
                return Some((Ok(frame), st));
            }

            // Catch up any commits committed either before or since the last poll
            enqueue_missed_commits(&mut st).await;
            if let Some(frame) = st.pending_frames.pop_front() {
                return Some((Ok(frame), st));
            }

            tokio::select! {
                recv_res = st.rx.recv() => {
                    match recv_res {
                        Ok(sig) => {
                            if !is_session_still_active(&st).await {
                                return None;
                            }
                            if sig.workspace_id == st.workspace_id && sig.commit_id > st.cursor {
                                enqueue_missed_commits(&mut st).await;
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            if !is_session_still_active(&st).await {
                                return None;
                            }
                            enqueue_missed_commits(&mut st).await;
                        }
                        Err(broadcast::error::RecvError::Closed) => {
                            return None;
                        }
                    }
                }
                _ = tokio::time::sleep(Duration::from_millis(120)) => {
                    if !is_session_still_active(&st).await {
                        return None;
                    }
                    enqueue_missed_commits(&mut st).await;
                }
            }
        }
    }))
}

async fn is_session_still_active(st: &SseState) -> bool {
    let now = (st.now_fn)();
    if now >= st.token_exp {
        return false;
    }
    match st
        .store
        .get_gateway_session(&st.workspace_id, &st.session_id)
        .await
    {
        Ok(Some(rec)) => rec.revoked_at.is_none() && rec.max_expires_at.timestamp() > now,
        Ok(None) | Err(_) => false,
    }
}

async fn enqueue_missed_commits(st: &mut SseState) {
    let start_cursor = st.cursor;
    if start_cursor > 0
        && let Ok(Some(ws)) = st.store.get_workspace(&st.workspace_id).await
        && start_cursor <= ws.pruned_through_commit_id
    {
        st.cursor = ws.head_commit_id;
        let resync_frame = format!(
            "event: resync\ndata: {{\"headCommitId\":{}}}\n\n",
            ws.head_commit_id
        );
        st.pending_frames.push_back(Bytes::from(resync_frame));
        return;
    }

    let mut staged_frames = Vec::new();
    let mut next_cursor = start_cursor;
    loop {
        let Ok(events) = st
            .store
            .commits_since(&st.workspace_id, next_cursor, 256)
            .await
        else {
            return;
        };
        if events.is_empty() {
            break;
        }
        let batch_len = events.len();
        for ev in events {
            if ev.commit_id > next_cursor {
                next_cursor = ev.commit_id;
            }
            if let Some(filtered) = filter_event_for_policy(ev, &st.policy)
                && let Ok(json) = serde_json::to_string(&filtered)
            {
                let frame = format!(
                    "id: {}\nevent: commit\ndata: {json}\n\n",
                    filtered.commit_id
                );
                staged_frames.push(Bytes::from(frame));
            }
        }
        if batch_len < 256 {
            break;
        }
    }

    // Re-check pruned watermark AFTER reading commits_since so a concurrent GC prune
    // cannot drop intermediate commit events without triggering `event: resync`.
    if start_cursor > 0
        && let Ok(Some(ws_after)) = st.store.get_workspace(&st.workspace_id).await
        && start_cursor <= ws_after.pruned_through_commit_id
    {
        st.cursor = ws_after.head_commit_id;
        let resync_frame = format!(
            "event: resync\ndata: {{\"headCommitId\":{}}}\n\n",
            ws_after.head_commit_id
        );
        st.pending_frames.push_back(Bytes::from(resync_frame));
        return;
    }

    st.cursor = next_cursor;
    for f in staged_frames {
        st.pending_frames.push_back(f);
    }
}

pub fn filter_event_for_policy(
    mut event: CommitEvent,
    policy: &AccessPolicy,
) -> Option<CommitEvent> {
    if !policy.is_read_restricted() {
        return Some(event);
    }
    let mut rewritten = Vec::with_capacity(event.changes.len());
    for mut ch in event.changes {
        let dest_ok = policy.check_read(&to_abs_path(&ch.path)).is_ok();
        if ch.op == "rename" {
            let src_ok = ch
                .previous_path
                .as_deref()
                .is_some_and(|p| policy.check_read(&to_abs_path(p)).is_ok());
            match (src_ok, dest_ok) {
                (true, true) => rewritten.push(ch),
                (false, true) => {
                    // Moved into read_roots from outside: redact secret previous_path & previous_sha256 and emit write
                    ch.op = "write".to_string();
                    ch.previous_path = None;
                    ch.previous_sha256 = None;
                    rewritten.push(ch);
                }
                (true, false) => {
                    // Moved out of read_roots: emit delete for the old visible path without leaking destination digest
                    if let Some(prev) = ch.previous_path.take() {
                        ch.op = "delete".to_string();
                        ch.path = prev;
                        ch.sha256 = None;
                        ch.previous_sha256 = None;
                        ch.symlink_target = None;
                        ch.mode = 0;
                        ch.byte_size = 0;
                        rewritten.push(ch);
                    }
                }
                (false, false) => {}
            }
        } else if dest_ok {
            if ch
                .previous_path
                .as_deref()
                .is_some_and(|p| policy.check_read(&to_abs_path(p)).is_err())
            {
                ch.previous_path = None;
                ch.previous_sha256 = None;
            }
            rewritten.push(ch);
        }
    }
    event.changes = rewritten;
    if event.changes.is_empty() {
        None
    } else {
        Some(event)
    }
}
