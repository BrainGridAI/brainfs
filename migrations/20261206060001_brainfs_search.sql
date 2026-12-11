-- BrainFS optional hybrid search schema: full-text tsvector + pgvector embeddings
-- ranked via Reciprocal Rank Fusion (K3: k = 60).

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS fs_chunks (
  workspace_id text NOT NULL REFERENCES fs_workspaces(workspace_id) ON DELETE CASCADE,
  path text NOT NULL CHECK (btrim(path) <> '' AND left(path, 1) <> '/'),
  chunk_index integer NOT NULL CHECK (chunk_index >= 0),
  sha256 text NOT NULL,
  content text NOT NULL,
  tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
  embedding vector(1536) NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, path, chunk_index)
);

CREATE INDEX IF NOT EXISTS idx_fs_chunks_ws_tsv
  ON fs_chunks USING GIN (tsv);

CREATE INDEX IF NOT EXISTS idx_fs_chunks_ws_path
  ON fs_chunks (workspace_id, path);

CREATE INDEX IF NOT EXISTS idx_fs_chunks_embedding_hnsw
  ON fs_chunks USING hnsw (embedding vector_cosine_ops);
