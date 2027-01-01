/**
 * SessionManager - Stateless HMAC-SHA256 token generation and validation.
 *
 * Tokens encode call_id, function name, expiry and a nonce, signed with a
 * shared secret. No server-side state is stored.
 */

import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { getLogger } from './Logger.js';

/** Decoded token debug info matching the Python SDK's nested return structure. */
export interface DebugTokenResult {
  valid_format: boolean;
  components?: {
    call_id: string;
    function: string;
    expiry: string;
    expiry_date: string | null;
    nonce: string;
    signature: string;
  };
  status?: {
    current_time: number;
    is_expired: boolean | null;
    expires_in_seconds: number | null;
  };
  parts_count?: number;
  token_length?: number;
  error?: string;
}

/**
 * Split a decoded token into its five fields: call id, function, expiry,
 * nonce and signature. The call id comes first and may itself contain dots
 * (composed conversation ids such as `root.2`); the other four fields never
 * do, so split from the right. Returns `null` when there are fewer than five.
 */
function splitTokenParts(decoded: string): [string, string, string, string, string] | null {
  const parts = decoded.split('.');
  if (parts.length < 5) return null;
  const [fn, expiry, nonce, signature] = parts.slice(-4) as [string, string, string, string];
  return [parts.slice(0, -4).join('.'), fn, expiry, nonce, signature];
}

/** Stateless HMAC-SHA256 token manager for SWAIG function call authentication and per-session metadata storage. */
export class SessionManager {
  /** Token validity duration in seconds. */
  tokenExpirySecs: number;
  /** HMAC signing secret. */
  secretKey: string;
  /**
   * When true, {@link debugToken} decodes token internals.
   * When false (default), it returns `{ error: "debug mode not enabled" }`.
   */
  debugMode = false;
  private sessionMetadata: Map<string, Record<string, unknown>> = new Map();
  private sessionTimestamps: Map<string, number> = new Map();
  private log = getLogger('SessionManager');

  /**
   * Create a new SessionManager.
   * @param tokenExpirySecs - Token validity duration in seconds (default 900).
   * @param secretKey - HMAC signing secret; a random key is generated if omitted.
   */
  constructor(tokenExpirySecs = 900, secretKey?: string) {
    this.tokenExpirySecs = tokenExpirySecs;
    this.secretKey = secretKey ?? randomBytes(32).toString('hex');
  }

  /**
   * Return the given callId or generate a new random session identifier.
   * @param callId - Existing call ID to reuse.
   * @returns The call ID string.
   */
  createSession(callId?: string): string {
    if (callId) return callId;
    return randomBytes(16).toString('base64url');
  }

  /**
   * Generate a signed token binding a function name to a call ID.
   * @param functionName - The SWAIG function name to bind.
   * @param callId - The call ID to bind.
   * @returns The token, in urlsafe base64 with its `=` padding.
   */
  generateToken(functionName: string, callId: string): string {
    const expiry = Math.floor(Date.now() / 1000) + this.tokenExpirySecs;
    // 8 random bytes -> 16 hex chars (parity with Python's secrets.token_hex(8)).
    const nonce = randomBytes(8).toString('hex');
    const message = `${callId}:${functionName}:${expiry}:${nonce}`;
    const signature = createHmac('sha256', this.secretKey).update(message).digest('hex');
    const token = `${callId}.${functionName}.${expiry}.${nonce}.${signature}`;
    // urlsafe base64 with its '=' padding, as the reference's
    // urlsafe_b64encode writes it: the reference's decoder refuses a token
    // without it. Node's 'base64url' drops the padding.
    const encoded = Buffer.from(token).toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
    this.log.debug('created_token', { function: functionName, call_id: callId });
    return encoded;
  }

  /**
   * Generate a signed token. Equivalent to {@link generateToken} (same
   * parameter order); both exist to match the Python SDK (`SessionManager`
   * exposes `generate_token` and `create_tool_token`).
   * @param functionName - The SWAIG function name to bind.
   * @param callId - The call ID to bind.
   * @returns The token, in urlsafe base64 with its `=` padding.
   */
  createToolToken(functionName: string, callId: string): string {
    return this.generateToken(functionName, callId);
  }

  /**
   * Validate a token against the expected call ID and function name.
   * @param callId - The expected call ID.
   * @param functionName - The expected function name.
   * @param token - The token to validate, urlsafe base64 with or without its
   *   padding.
   * @returns True if the token is valid and not expired.
   */
  validateToken(callId: string, functionName: string, token: string): boolean {
    return this._validateTokenFor([callId], functionName, token);
  }

  /**
   * @internal Validate a token that may name any of `callIds`, logging a
   * call-ID mismatch only when it names none of them. AgentBase uses it for a
   * chat session, whose token names the conversation and whose requests can
   * arrive under the chat service's own call ID.
   */
  _validateTokenFor(callIds: readonly string[], functionName: string, token: string): boolean {
    const candidates = callIds.filter((id) => typeof id === 'string' && id !== '');
    try {
      const decoded = Buffer.from(token, 'base64url').toString();
      const parts = splitTokenParts(decoded);
      if (!parts) {
        this.log.warn('token_invalid', { function: functionName });
        return false;
      }
      const [tokenCallId, tokenFunction, tokenExpiry, tokenNonce, tokenSignature] = parts;

      if (candidates.length === 0) {
        this.log.warn('token_rejected_no_call_id', { function: functionName });
        return false;
      }
      if (tokenFunction !== functionName) {
        this.log.warn('token_function_mismatch', { expected: functionName, got: tokenFunction });
        return false;
      }

      const expiry = parseInt(tokenExpiry, 10);
      if (expiry <= Math.floor(Date.now() / 1000)) {
        this.log.warn('token_expired', { function: functionName });
        return false;
      }

      const message = `${tokenCallId}:${tokenFunction}:${tokenExpiry}:${tokenNonce}`;
      const expectedSig = createHmac('sha256', this.secretKey).update(message).digest('hex');
      // CONSTANT-TIME compare (parity with Python's hmac.compare_digest) — a
      // plain `!==` short-circuits at the first mismatched character and leaks
      // signature bytes via timing. A length mismatch is not secret (the HMAC
      // hex digest is a fixed 64 chars) so guarding it before timingSafeEqual
      // (which requires equal-length buffers) is safe.
      const sigBuf = Buffer.from(tokenSignature, 'utf-8');
      const expectedBuf = Buffer.from(expectedSig, 'utf-8');
      if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
        this.log.warn('token_invalid', { function: functionName });
        return false;
      }
      if (!candidates.includes(tokenCallId)) {
        this.log.warn('token_call_id_mismatch', {
          expected: candidates.length === 1 ? candidates[0] : candidates,
          got: tokenCallId,
        });
        return false;
      }

      this.log.debug('token_valid', { function: functionName });
      return true;
    } catch {
      this.log.warn('token_invalid', { function: functionName });
      return false;
    }
  }

  /**
   * Validate a token. Equivalent to {@link validateToken}, but **note the
   * different parameter order** — `validateToolToken(functionName, token,
   * callId)` vs `validateToken(callId, functionName, token)`. Both exist for
   * matching the Python SDK (`SessionManager.validate_token` / `validate_tool_token`,
   * which use these exact orders). The forwarding maps the arguments to the
   * correct positions, so both produce identical validation for the same
   * logical token; just be careful not to pass arguments in the wrong order
   * when switching between the two names.
   * @param functionName - The expected function name.
   * @param token - The token to validate, urlsafe base64 with or without its
   *   padding.
   * @param callId - The expected call ID.
   * @returns True if the token is valid and not expired.
   */
  validateToolToken(functionName: string, token: string, callId: string): boolean {
    return this.validateToken(callId, functionName, token);
  }

  /**
   * Debug a token without validating it.
   *
   * Requires {@link debugMode} to be `true`. When disabled, returns
   * `{ error: "debug mode not enabled" }` matching the Python SDK behaviour.
   *
   * @param token - The base64url-encoded token to decode.
   * @returns A nested debug structure matching the Python SDK, or an error object.
   */
  debugToken(token: string): DebugTokenResult {
    if (!this.debugMode) {
      return { valid_format: false, error: 'debug mode not enabled' };
    }
    try {
      const decoded = Buffer.from(token, 'base64url').toString();
      const parts = splitTokenParts(decoded);
      if (!parts) {
        return {
          valid_format: false,
          parts_count: decoded.split('.').length,
          token_length: token ? token.length : 0,
        };
      }
      const [tokenCallId, tokenFunction, tokenExpiry, tokenNonce, tokenSignature] = parts;

      const currentTime = Math.floor(Date.now() / 1000);
      let expiry: number | null = null;
      let isExpired: boolean | null = null;
      let expiresIn: number | null = null;
      let expiryDate: string | null = null;
      const parsed = parseInt(tokenExpiry, 10);
      if (!Number.isNaN(parsed)) {
        expiry = parsed;
        isExpired = expiry < currentTime;
        expiresIn = isExpired ? 0 : expiry - currentTime;
        expiryDate = new Date(expiry * 1000).toISOString();
      }

      return {
        valid_format: true,
        components: {
          call_id: tokenCallId.length > 8 ? tokenCallId.slice(0, 8) + '...' : tokenCallId,
          function: tokenFunction,
          expiry: tokenExpiry,
          expiry_date: expiryDate,
          nonce: tokenNonce,
          signature:
            tokenSignature.length > 8 ? tokenSignature.slice(0, 8) + '...' : tokenSignature,
        },
        status: {
          current_time: currentTime,
          is_expired: isExpired,
          expires_in_seconds: expiresIn,
        },
      };
    } catch (e: unknown) {
      return {
        valid_format: false,
        error: e instanceof Error ? e.message : String(e),
        token_length: token ? token.length : 0,
      };
    }
  }

  /**
   * Retrieve metadata associated with a session.
   *
   * Returns an empty object when no metadata has been stored for the session,
   * matching Python SDK behavior (`get_session_metadata` always returns `{}`).
   * Callers can safely check truthiness or iterate keys without a null guard.
   *
   * @param sessionId - The session identifier.
   * @returns The metadata record for the session, or `{}` if no metadata exists.
   */
  getSessionMetadata(sessionId: string): Record<string, unknown> {
    return this.sessionMetadata.get(sessionId) ?? {};
  }

  /**
   * Merge metadata into a session, creating the entry if it does not exist.
   *
   * @param sessionId - The session identifier.
   * @param metadataOrKey - A metadata record to merge.
   */
  setSessionMetadata(sessionId: string, metadataOrKey: Record<string, unknown>): void;
  /**
   * Set one metadata key on a session, creating the entry if it does not
   * exist. This form matches the Python SDK's `set_session_metadata`.
   *
   * @param sessionId - The session identifier.
   * @param key - The metadata key to set.
   * @param value - The value to set.
   * @returns Always `true`.
   */
  setSessionMetadata(sessionId: string, key: string, value: unknown): boolean;
  setSessionMetadata(
    sessionId: string,
    metadataOrKey: Record<string, unknown> | string,
    value?: unknown,
  ): void | boolean {
    if (typeof metadataOrKey === 'string') {
      // Python-compatible single key/value overload — returns bool for parity
      this.sessionMetadata.set(sessionId, {
        ...this.sessionMetadata.get(sessionId),
        [metadataOrKey]: value,
      });
      this.sessionTimestamps.set(sessionId, Date.now());
      if (this.sessionMetadata.size > 1000) {
        this.cleanup();
      }
      return true;
    }
    this.sessionMetadata.set(sessionId, {
      ...this.sessionMetadata.get(sessionId),
      ...metadataOrKey,
    });
    this.sessionTimestamps.set(sessionId, Date.now());
    // Auto-cleanup when map grows too large
    if (this.sessionMetadata.size > 1000) {
      this.cleanup();
    }
  }

  /**
   * Remove session metadata entries older than `maxAgeMs`.
   * @param maxAgeMs - Maximum age in milliseconds (defaults to `tokenExpirySecs * 1000`).
   */
  cleanup(maxAgeMs?: number): void {
    const maxAge = maxAgeMs ?? this.tokenExpirySecs * 1000;
    const cutoff = Date.now() - maxAge;
    for (const [id, ts] of this.sessionTimestamps) {
      if (ts <= cutoff) {
        this.sessionMetadata.delete(id);
        this.sessionTimestamps.delete(id);
      }
    }
  }

  /**
   * Legacy method retained for API compatibility with the Python SDK.
   * Does nothing and returns `true`.
   * @param _callId - The call/session identifier (unused).
   * @returns Always `true`.
   */
  activateSession(_callId: string): boolean {
    return true;
  }

  /**
   * Legacy method retained for API compatibility with the Python SDK.
   * Does nothing and returns `true`.
   * @param _callId - The call/session identifier (unused).
   * @returns Always `true`.
   */
  endSession(_callId: string): boolean {
    return true;
  }

  /**
   * Delete all metadata for a session.
   * @param sessionId - The session identifier.
   * @returns True if the session existed and was deleted.
   */
  deleteSessionMetadata(sessionId: string): boolean {
    return this.sessionMetadata.delete(sessionId);
  }
}
