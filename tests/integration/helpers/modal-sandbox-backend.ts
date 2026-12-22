/**
 * How to read which Modal sandbox backend created a sandbox.
 *
 * Modal picks the backend from the client that creates the sandbox: npm `modal` 0.11.0 or later
 * uses the new backend unless `MODAL_SANDBOX_V2` (or `sandbox_v2` in the `~/.modal.toml` profile)
 * is a false value. An older client stays on the old backend with no error, so the sandbox id is
 * the proof: the new backend issues `sb-` plus a 26-character ULID (Crockford base32, starts `01`),
 * the old backend issues `sb-` plus 22 base62 characters.
 */

/** The first npm `modal` release whose sandboxes run on the new backend. */
export const MODAL_NEW_BACKEND_MIN_CLIENT = "0.11.0";

export const MODAL_NEW_BACKEND_SANDBOX_ID = /^sb-01[0-9A-HJKMNP-TV-Z]{24}$/;
export const MODAL_OLD_BACKEND_SANDBOX_ID = /^sb-[0-9A-Za-z]{22}$/;

export type ModalSandboxBackend = "new" | "old" | "unknown";

export function modalSandboxBackend(sandboxId: string): ModalSandboxBackend {
  if (MODAL_NEW_BACKEND_SANDBOX_ID.test(sandboxId)) return "new";
  if (MODAL_OLD_BACKEND_SANDBOX_ID.test(sandboxId)) return "old";
  return "unknown";
}
