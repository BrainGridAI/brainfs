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
    policy: AccessPolicy,
    cursor: i64,
    sent_connected_banner: bool,
    pending_frames: std::collections::VecDeque<Bytes>,
}

pub fn build_sse_commit_stream(
    store: Arc<dyn BrainFsStore>,
    broadcaster: &CommitBroadcaster,
    workspace_id: String,
    policy: AccessPolicy,
    since_commit_id: i64,
) -> SseByteStream {
    // Subscribe BEFORE running the initial `commits_since` replay so commits that
    // land concurrently with replay cannot fall into a gap.
    let rx = broadcaster.subscribe();
    let initial = SseState {
        store,
        rx,
        workspace_id,
        policy,
        cursor: since_commit_id.max(0),
        sent_connected_banner: false,
        pending_frames: std::collections::VecDeque::new(),
    };

    Box::pin(stream::unfold(initial, |mut st| async move {
        loop {
            if !st.sent_connected_banner {
                st.sent_connected_banner = true;
                enqueue_missed_commits(&mut st).await;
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
                            if sig.workspace_id == st.workspace_id && sig.commit_id > st.cursor {
                                enqueue_missed_commits(&mut st).await;
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => {
                            enqueue_missed_commits(&mut st).await;
                        }
                        Err(broadcast::error::RecvError::Closed) => {
                            return None;
                        }
                    }
                }
                _ = tokio::time::sleep(Duration::from_millis(120)) => {
                    enqueue_missed_commits(&mut st).await;
                }
            }
        }
    }))
}

async fn enqueue_missed_commits(st: &mut SseState) {
    loop {
        let Ok(events) = st
            .store
            .commits_since(&st.workspace_id, st.cursor, 256)
            .await
        else {
            break;
        };
        if events.is_empty() {
            break;
        }
        let batch_len = events.len();
        for ev in events {
            if ev.commit_id > st.cursor {
                st.cursor = ev.commit_id;
            }
            if let Some(filtered) = filter_event_for_policy(ev, &st.policy)
                && let Ok(json) = serde_json::to_string(&filtered)
            {
                let frame = format!(
                    "id: {}\nevent: commit\ndata: {json}\n\n",
                    filtered.commit_id
                );
                st.pending_frames.push_back(Bytes::from(frame));
            }
        }
        if batch_len < 256 {
            break;
        }
    }
}

fn filter_event_for_policy(mut event: CommitEvent, policy: &AccessPolicy) -> Option<CommitEvent> {
    if policy.read_roots().is_empty() {
        return Some(event);
    }
    event.changes.retain(|ch| {
        let abs = to_abs_path(&ch.path);
        policy.check_read(&abs).is_ok()
    });
    if event.changes.is_empty() {
        None
    } else {
        Some(event)
    }
}
