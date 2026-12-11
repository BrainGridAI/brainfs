use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use brainfs_core::BrainFsError;
use brainfs_core::store::BrainFsStore;
use brainfs_core::vfs::{AccessPolicy, WriteRules};
use chrono::{TimeZone, Utc};
use hmac::{Hmac, Mac};
use http::StatusCode;
use serde::{Deserialize, Serialize};
use sha2::Sha256;

type HmacSha256 = Hmac<Sha256>;

const ACCESS_PREFIX: &str = "bfs_at_v1";
const REFRESH_PREFIX: &str = "bfs_rt_v1";

pub const DEFAULT_TOKEN_TTL_SECS: u64 = 300;
pub const DEFAULT_MAX_SESSION_SECS: u64 = 28_800;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MintTokenOptions {
    pub workspace_id: String,
    pub session_id: String,
    #[serde(default)]
    pub read_roots: Option<Vec<String>>,
    #[serde(default)]
    pub write_rules: Option<WriteRules>,
    #[serde(default = "default_ttl_secs")]
    pub ttl_secs: u64,
    #[serde(default = "default_max_session_secs")]
    pub max_session_secs: u64,
    #[serde(default)]
    pub now_epoch_secs: Option<i64>,
}

fn default_ttl_secs() -> u64 {
    DEFAULT_TOKEN_TTL_SECS
}

fn default_max_session_secs() -> u64 {
    DEFAULT_MAX_SESSION_SECS
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MintedSessionTokens {
    pub workspace_id: String,
    pub session_id: String,
    pub access_token: String,
    pub refresh_token: String,
    pub expires_at: i64,
    pub max_expires_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RefreshedTokenResponse {
    pub workspace_id: String,
    pub session_id: String,
    pub access_token: String,
    pub expires_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccessTokenClaims {
    pub kind: String,
    pub workspace_id: String,
    pub session_id: String,
    #[serde(default)]
    pub read_roots: Option<Vec<String>>,
    #[serde(default)]
    pub write_rules: Option<WriteRules>,
    pub iat: i64,
    pub exp: i64,
    pub max_exp: i64,
}

impl AccessTokenClaims {
    pub fn build_policy(&self) -> Result<AccessPolicy, BrainFsError> {
        AccessPolicy::new(self.read_roots.clone(), self.write_rules.clone())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RefreshTokenClaims {
    pub kind: String,
    pub workspace_id: String,
    pub session_id: String,
    #[serde(default)]
    pub read_roots: Option<Vec<String>>,
    #[serde(default)]
    pub write_rules: Option<WriteRules>,
    pub ttl_secs: u64,
    pub iat: i64,
    pub max_exp: i64,
}

#[derive(Debug, Clone)]
pub struct GatewayAuthError {
    pub status: StatusCode,
    pub code: &'static str,
    pub message: String,
}

impl GatewayAuthError {
    pub fn unauthorized(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::UNAUTHORIZED,
            code,
            message: message.into(),
        }
    }

    pub fn forbidden(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::FORBIDDEN,
            code,
            message: message.into(),
        }
    }
}

pub async fn mint_session_tokens(
    store: &dyn BrainFsStore,
    signing_secret: &[u8],
    opts: MintTokenOptions,
) -> Result<MintedSessionTokens, BrainFsError> {
    if signing_secret.len() < 16 {
        return Err(BrainFsError::InvalidArgument(
            "gateway signing secret must be at least 16 bytes".to_string(),
        ));
    }
    if opts.workspace_id.trim().is_empty() {
        return Err(BrainFsError::InvalidArgument(
            "workspace_id must not be empty".to_string(),
        ));
    }
    if opts.session_id.trim().is_empty() {
        return Err(BrainFsError::InvalidArgument(
            "session_id must not be empty".to_string(),
        ));
    }
    if opts.ttl_secs == 0 || opts.max_session_secs == 0 {
        return Err(BrainFsError::InvalidArgument(
            "ttl_secs and max_session_secs must be positive".to_string(),
        ));
    }

    // Validate policy upfront so invalid globs or traversal paths fail at mint time.
    let _ = AccessPolicy::new(opts.read_roots.clone(), opts.write_rules.clone())?;

    let now = opts
        .now_epoch_secs
        .unwrap_or_else(|| Utc::now().timestamp());
    let max_exp = now + opts.max_session_secs as i64;
    let exp = (now + opts.ttl_secs as i64).min(max_exp);

    let max_exp_dt = Utc
        .timestamp_opt(max_exp, 0)
        .single()
        .ok_or_else(|| BrainFsError::InvalidArgument("invalid max_expires_at timestamp".into()))?;

    store
        .upsert_gateway_session(&opts.workspace_id, &opts.session_id, max_exp_dt)
        .await?;

    let access_claims = AccessTokenClaims {
        kind: "access".to_string(),
        workspace_id: opts.workspace_id.clone(),
        session_id: opts.session_id.clone(),
        read_roots: opts.read_roots.clone(),
        write_rules: opts.write_rules.clone(),
        iat: now,
        exp,
        max_exp,
    };

    let refresh_claims = RefreshTokenClaims {
        kind: "refresh".to_string(),
        workspace_id: opts.workspace_id.clone(),
        session_id: opts.session_id.clone(),
        read_roots: opts.read_roots,
        write_rules: opts.write_rules,
        ttl_secs: opts.ttl_secs,
        iat: now,
        max_exp,
    };

    let access_token = sign_token(ACCESS_PREFIX, &access_claims, signing_secret)?;
    let refresh_token = sign_token(REFRESH_PREFIX, &refresh_claims, signing_secret)?;

    Ok(MintedSessionTokens {
        workspace_id: opts.workspace_id,
        session_id: opts.session_id,
        access_token,
        refresh_token,
        expires_at: exp,
        max_expires_at: max_exp,
    })
}

pub fn verify_access_token_stateless(
    signing_secret: &[u8],
    token: &str,
    now_epoch_secs: i64,
    requested_workspace_id: Option<&str>,
) -> Result<AccessTokenClaims, GatewayAuthError> {
    let claims: AccessTokenClaims =
        verify_signed_payload(ACCESS_PREFIX, token, signing_secret, "invalid_token")?;
    if claims.kind != "access" {
        return Err(GatewayAuthError::unauthorized(
            "invalid_token",
            "expected access token",
        ));
    }
    if now_epoch_secs > claims.exp {
        return Err(GatewayAuthError::unauthorized(
            "token_expired",
            "access token has expired",
        ));
    }
    if now_epoch_secs > claims.max_exp {
        return Err(GatewayAuthError::unauthorized(
            "session_max_exceeded",
            "gateway session exceeded max_session_secs",
        ));
    }
    if let Some(req_ws) = requested_workspace_id
        && !req_ws.is_empty()
        && req_ws != claims.workspace_id
    {
        return Err(GatewayAuthError::forbidden(
            "workspace_mismatch",
            format!(
                "token is scoped to workspace '{}', cannot access '{req_ws}'",
                claims.workspace_id
            ),
        ));
    }
    Ok(claims)
}

pub async fn verify_access_token_active(
    store: &dyn BrainFsStore,
    signing_secret: &[u8],
    token: &str,
    now_epoch_secs: i64,
    requested_workspace_id: Option<&str>,
) -> Result<AccessTokenClaims, GatewayAuthError> {
    let claims = verify_access_token_stateless(
        signing_secret,
        token,
        now_epoch_secs,
        requested_workspace_id,
    )?;

    let session = store
        .get_gateway_session(&claims.workspace_id, &claims.session_id)
        .await
        .map_err(|e| {
            GatewayAuthError::unauthorized(
                "invalid_token",
                format!("failed to verify gateway session: {e}"),
            )
        })?;

    let Some(record) = session else {
        return Err(GatewayAuthError::unauthorized(
            "invalid_token",
            "gateway session does not exist",
        ));
    };
    if record.revoked_at.is_some() {
        return Err(GatewayAuthError::unauthorized(
            "session_revoked",
            "gateway session has been revoked",
        ));
    }
    if now_epoch_secs > record.max_expires_at.timestamp() {
        return Err(GatewayAuthError::unauthorized(
            "session_max_exceeded",
            "gateway session exceeded max_session_secs",
        ));
    }

    Ok(claims)
}

pub async fn refresh_access_token(
    store: &dyn BrainFsStore,
    signing_secret: &[u8],
    refresh_token: &str,
    now_epoch_secs: i64,
) -> Result<RefreshedTokenResponse, GatewayAuthError> {
    let claims: RefreshTokenClaims = verify_signed_payload(
        REFRESH_PREFIX,
        refresh_token,
        signing_secret,
        "invalid_refresh_token",
    )?;
    if claims.kind != "refresh" {
        return Err(GatewayAuthError::unauthorized(
            "invalid_refresh_token",
            "expected refresh token",
        ));
    }

    let session = store
        .get_gateway_session(&claims.workspace_id, &claims.session_id)
        .await
        .map_err(|e| {
            GatewayAuthError::unauthorized(
                "invalid_refresh_token",
                format!("failed to read gateway session: {e}"),
            )
        })?;

    let Some(record) = session else {
        return Err(GatewayAuthError::unauthorized(
            "invalid_refresh_token",
            "gateway session not found",
        ));
    };
    if record.revoked_at.is_some() {
        return Err(GatewayAuthError::unauthorized(
            "session_revoked",
            "gateway session has been revoked",
        ));
    }
    if now_epoch_secs > claims.max_exp || now_epoch_secs > record.max_expires_at.timestamp() {
        return Err(GatewayAuthError::unauthorized(
            "session_max_exceeded",
            "gateway session exceeded max_session_secs",
        ));
    }

    let exp = (now_epoch_secs + claims.ttl_secs as i64)
        .min(claims.max_exp)
        .min(record.max_expires_at.timestamp());

    let access_claims = AccessTokenClaims {
        kind: "access".to_string(),
        workspace_id: claims.workspace_id.clone(),
        session_id: claims.session_id.clone(),
        read_roots: claims.read_roots,
        write_rules: claims.write_rules,
        iat: now_epoch_secs,
        exp,
        max_exp: claims.max_exp,
    };

    let access_token = sign_token(ACCESS_PREFIX, &access_claims, signing_secret).map_err(|e| {
        GatewayAuthError::unauthorized(
            "invalid_refresh_token",
            format!("failed to mint refreshed access token: {e}"),
        )
    })?;

    Ok(RefreshedTokenResponse {
        workspace_id: claims.workspace_id,
        session_id: claims.session_id,
        access_token,
        expires_at: exp,
    })
}

fn sign_token<T: Serialize>(
    prefix: &str,
    claims: &T,
    signing_secret: &[u8],
) -> Result<String, BrainFsError> {
    let payload_bytes = serde_json::to_vec(claims)
        .map_err(|e| BrainFsError::Storage(format!("serialize token claims failed: {e}")))?;
    let payload_b64 = URL_SAFE_NO_PAD.encode(&payload_bytes);
    let signing_input = format!("{prefix}.{payload_b64}");

    let mut mac = HmacSha256::new_from_slice(signing_secret)
        .map_err(|e| BrainFsError::InvalidArgument(format!("invalid HMAC secret: {e}")))?;
    mac.update(signing_input.as_bytes());
    let sig_b64 = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());

    Ok(format!("{signing_input}.{sig_b64}"))
}

fn verify_signed_payload<T: for<'de> Deserialize<'de>>(
    expected_prefix: &str,
    raw: &str,
    signing_secret: &[u8],
    invalid_code: &'static str,
) -> Result<T, GatewayAuthError> {
    let mut parts = raw.trim().splitn(3, '.');
    let (Some(prefix), Some(payload_b64), Some(sig_b64)) =
        (parts.next(), parts.next(), parts.next())
    else {
        return Err(GatewayAuthError::unauthorized(
            invalid_code,
            "malformed gateway token",
        ));
    };
    if prefix != expected_prefix {
        return Err(GatewayAuthError::unauthorized(
            invalid_code,
            "unexpected token prefix",
        ));
    }

    let sig_bytes = URL_SAFE_NO_PAD
        .decode(sig_b64)
        .map_err(|_| GatewayAuthError::unauthorized(invalid_code, "invalid token signature"))?;

    let signing_input = format!("{prefix}.{payload_b64}");
    let mut mac = HmacSha256::new_from_slice(signing_secret)
        .map_err(|_| GatewayAuthError::unauthorized(invalid_code, "invalid gateway signing key"))?;
    mac.update(signing_input.as_bytes());
    mac.verify_slice(&sig_bytes)
        .map_err(|_| GatewayAuthError::unauthorized(invalid_code, "token signature mismatch"))?;

    let payload_bytes = URL_SAFE_NO_PAD
        .decode(payload_b64)
        .map_err(|_| GatewayAuthError::unauthorized(invalid_code, "invalid token payload"))?;

    serde_json::from_slice::<T>(&payload_bytes)
        .map_err(|_| GatewayAuthError::unauthorized(invalid_code, "invalid token claims"))
}

pub fn extract_bearer_token(headers: &http::HeaderMap) -> Result<String, GatewayAuthError> {
    let Some(raw) = headers.get(http::header::AUTHORIZATION) else {
        return Err(GatewayAuthError::unauthorized(
            "missing_token",
            "missing Authorization Bearer header",
        ));
    };
    let text = raw.to_str().map_err(|_| {
        GatewayAuthError::unauthorized("invalid_token", "invalid Authorization header")
    })?;
    let Some(rest) = text
        .strip_prefix("Bearer ")
        .or_else(|| text.strip_prefix("bearer "))
    else {
        return Err(GatewayAuthError::unauthorized(
            "invalid_token",
            "Authorization header must use Bearer scheme",
        ));
    };
    let trimmed = rest.trim();
    if trimmed.is_empty() {
        return Err(GatewayAuthError::unauthorized(
            "missing_token",
            "empty Bearer token",
        ));
    }
    Ok(trimmed.to_string())
}
