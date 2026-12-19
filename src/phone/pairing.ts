import { createHash, randomUUID } from "node:crypto";

export interface PairingChallenge {
  readonly challengeId: string;
  readonly pairingUrl: string;
  readonly code: string;
  readonly expiresAt: number;
}

export interface PairingRequest {
  readonly requestId: string;
  readonly challengeId: string;
  readonly deviceName: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly status: "pending" | "approved" | "rejected" | "expired";
  readonly deviceId?: string;
}

export interface PairingSession {
  readonly sessionId: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly csrfToken: string;
  readonly sessionToken: string;
  readonly expiresAt: number;
  readonly createdAt: number;
  readonly lastSeenAt: number;
}

interface ChallengeRecord {
  readonly challenge: PairingChallenge;
  readonly tokenHash: string;
  used: boolean;
}

interface RequestRecord extends PairingRequest {
  readonly tokenHash: string;
}

interface SessionRecord extends PairingSession {
  readonly tokenHash: string;
  lastSeenAt: number;
}

export class PairingError extends Error {
  public readonly code: "PAIRING_TOKEN_INVALID" | "PAIRING_REQUEST_NOT_FOUND" | "PAIRING_REQUEST_EXPIRED" | "PAIRING_BUSY" | "SESSION_INVALID" | "DEVICE_LIMIT_REACHED";
  public constructor(code: "PAIRING_TOKEN_INVALID" | "PAIRING_REQUEST_NOT_FOUND" | "PAIRING_REQUEST_EXPIRED" | "PAIRING_BUSY" | "SESSION_INVALID" | "DEVICE_LIMIT_REACHED") {
    super(code);
    this.code = code;
    this.name = "PairingError";
  }
}

export interface PairingServiceOptions {
  readonly now?: () => number;
  readonly challengeTtlMs?: number;
  readonly sessionTtlMs?: number;
  readonly maxPendingRequests?: number;
  readonly maxSessions?: number;
  readonly randomToken?: () => string;
}

/**
 * Local-first pairing. The raw token is present only in the challenge URL and
 * in the phone's first request; storage keeps only a digest. Approval is a
 * local Host action, so a copied URL cannot silently grant control.
 */
export class PairingService {
  private readonly now: () => number;
  private readonly challengeTtlMs: number;
  private readonly sessionTtlMs: number;
  private readonly maxPendingRequests: number;
  private readonly maxSessions: number;
  private readonly randomToken: () => string;
  private readonly challenges = new Map<string, ChallengeRecord>();
  private readonly requests = new Map<string, RequestRecord>();
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly sessionExpiryListeners = new Set<(session: PairingSession) => void>();

  public constructor(options: PairingServiceOptions = {}) {
    this.now = options.now ?? Date.now;
    this.challengeTtlMs = positive(options.challengeTtlMs, 10 * 60_000);
    this.sessionTtlMs = positive(options.sessionTtlMs, 24 * 60 * 60_000);
    this.maxPendingRequests = positive(options.maxPendingRequests, 3);
    this.maxSessions = positive(options.maxSessions, 4);
    this.randomToken = options.randomToken ?? (() => randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""));
  }

  /** Notify the owner when the long-lived pairing session itself expires. */
  public onSessionExpired(listener: (session: PairingSession) => void): () => void {
    this.sessionExpiryListeners.add(listener);
    return () => this.sessionExpiryListeners.delete(listener);
  }

  public createChallenge(origin: string): PairingChallenge {
    const normalizedOrigin = normalizeOrigin(origin);
    this.sweep();
    const token = this.randomToken();
    if (!/^[A-Za-z0-9_-]{32,256}$/u.test(token)) throw new Error("pairing token generator returned an unsafe token");
    const challenge: PairingChallenge = {
      challengeId: randomUUID(),
      pairingUrl: `${normalizedOrigin}/?pair=${encodeURIComponent(token)}`,
      code: token.slice(0, 8).toUpperCase(),
      expiresAt: this.now() + this.challengeTtlMs,
    };
    this.challenges.set(challenge.challengeId, { challenge, tokenHash: digest(token), used: false });
    return challenge;
  }

  public requestPairing(token: string, deviceName = "手机"): PairingRequest {
    this.sweep();
    const tokenHash = digest(token.trim());
    const record = [...this.challenges.values()].find((candidate) => equalDigest(candidate.tokenHash, tokenHash) && !candidate.used && candidate.challenge.expiresAt > this.now());
    if (record === undefined) throw new PairingError("PAIRING_TOKEN_INVALID");
    const pending = [...this.requests.values()].filter((request) => request.status === "pending");
    if (pending.length >= this.maxPendingRequests) throw new PairingError("PAIRING_BUSY");
    const existing = pending.find((request) => request.challengeId === record.challenge.challengeId && request.deviceName === cleanDeviceName(deviceName));
    if (existing !== undefined) return publicRequest(existing);
    const createdAt = this.now();
    const request: RequestRecord = {
      requestId: randomUUID(),
      challengeId: record.challenge.challengeId,
      deviceName: cleanDeviceName(deviceName),
      createdAt,
      expiresAt: record.challenge.expiresAt,
      status: "pending",
      tokenHash,
    };
    this.requests.set(request.requestId, request);
    return publicRequest(request);
  }

  public approve(requestId: string): PairingSession {
    this.sweep();
    const request = this.requests.get(requestId);
    if (request === undefined) throw new PairingError("PAIRING_REQUEST_NOT_FOUND");
    if (request.status !== "pending") throw new PairingError(request.status === "expired" ? "PAIRING_REQUEST_EXPIRED" : "PAIRING_REQUEST_NOT_FOUND");
    if (this.sessions.size >= this.maxSessions) throw new PairingError("DEVICE_LIMIT_REACHED");
    const challenge = this.challenges.get(request.challengeId);
    if (challenge === undefined || challenge.used || challenge.challenge.expiresAt <= this.now()) throw new PairingError("PAIRING_REQUEST_EXPIRED");
    challenge.used = true;
    const at = this.now();
    const deviceId = randomUUID();
    const sessionToken = this.randomToken();
    const session: SessionRecord = {
      sessionId: randomUUID(),
      deviceId,
      deviceName: request.deviceName,
      csrfToken: this.randomToken(),
      sessionToken,
      expiresAt: at + this.sessionTtlMs,
      createdAt: at,
      lastSeenAt: at,
      tokenHash: digest(sessionToken),
    };
    this.sessions.set(session.sessionId, session);
    this.requests.set(request.requestId, { ...request, status: "approved", deviceId });
    return publicSession(session);
  }

  public reject(requestId: string): PairingRequest {
    const request = this.requests.get(requestId);
    if (request === undefined) throw new PairingError("PAIRING_REQUEST_NOT_FOUND");
    if (request.status !== "pending") return publicRequest(request);
    const rejected: RequestRecord = { ...request, status: "rejected" };
    this.requests.set(requestId, rejected);
    return publicRequest(rejected);
  }

  public requestStatus(requestId: string): PairingRequest {
    this.sweep();
    const request = this.requests.get(requestId);
    if (request === undefined) throw new PairingError("PAIRING_REQUEST_NOT_FOUND");
    return publicRequest(request);
  }

  /**
   * The phone proves possession of the one-time URL token while polling. The
   * local approval endpoint never needs to expose session secrets to a page
   * that only lists pending requests.
   */
  public claimApprovedSession(requestId: string, token: string): PairingSession {
    this.sweep();
    const request = this.requests.get(requestId);
    if (request === undefined) throw new PairingError("PAIRING_REQUEST_NOT_FOUND");
    if (request.status === "expired") throw new PairingError("PAIRING_REQUEST_EXPIRED");
    if (request.status !== "approved" || request.deviceId === undefined) throw new PairingError("PAIRING_REQUEST_NOT_FOUND");
    if (!equalDigest(request.tokenHash, digest(token.trim()))) throw new PairingError("PAIRING_TOKEN_INVALID");
    const session = [...this.sessions.values()].find((candidate) => candidate.deviceId === request.deviceId);
    if (session === undefined) throw new PairingError("SESSION_INVALID");
    return publicSession(session);
  }

  public pendingRequests(): readonly PairingRequest[] {
    this.sweep();
    return [...this.requests.values()].filter((request) => request.status === "pending").map(publicRequest);
  }

  public sessionsList(): readonly Omit<PairingSession, "sessionToken" | "csrfToken">[] {
    this.sweep();
    return [...this.sessions.values()].map((session) => {
      const { sessionToken: _token, csrfToken: _csrf, tokenHash: _hash, ...safe } = session;
      return safe;
    });
  }

  public authorize(sessionToken: string): PairingSession {
    this.sweep();
    const tokenHash = digest(sessionToken.trim());
    const record = [...this.sessions.values()].find((candidate) => equalDigest(candidate.tokenHash, tokenHash));
    if (record === undefined || record.expiresAt <= this.now()) throw new PairingError("SESSION_INVALID");
    record.lastSeenAt = this.now();
    return publicSession(record);
  }

  public revoke(sessionId: string): PairingSession | undefined {
    const session = this.sessions.get(sessionId);
    if (session === undefined) return undefined;
    this.sessions.delete(sessionId);
    return publicSession(session);
  }

  public sweep(): void {
    const now = this.now();
    for (const [id, record] of this.challenges) if (record.challenge.expiresAt <= now) this.challenges.delete(id);
    for (const [id, request] of this.requests) {
      if (request.expiresAt <= now && request.status === "pending") this.requests.set(id, { ...request, status: "expired" });
      if (request.status !== "pending" && request.expiresAt + this.sessionTtlMs <= now) this.requests.delete(id);
    }
    for (const [id, session] of this.sessions) {
      if (session.expiresAt <= now) {
        this.sessions.delete(id);
        const expired = publicSession(session);
        for (const listener of this.sessionExpiryListeners) listener(expired);
      }
    }
  }
}

function publicRequest(request: RequestRecord): PairingRequest {
  const { tokenHash: _tokenHash, ...safe } = request;
  return safe;
}

function publicSession(session: SessionRecord): PairingSession {
  const { tokenHash: _tokenHash, ...publicValue } = session;
  return publicValue;
}

function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function equalDigest(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return difference === 0;
}

function cleanDeviceName(value: string): string {
  const cleaned = value.trim().replace(/[\u0000-\u001f\u007f]/gu, "").slice(0, 80);
  return cleaned || "手机";
}

function normalizeOrigin(origin: string): string {
  if (origin.includes("%")) throw new Error("pairing origin must not contain encoded path characters");
  const url = new URL(origin);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]"))) {
    throw new Error("pairing origin must be HTTPS, or localhost for development");
  }
  if (url.username || url.password || url.search || url.hash || url.pathname.includes("\\") || url.pathname.includes("%") || url.pathname.includes("//") || /[\u0000-\u0020]/u.test(url.pathname) || url.pathname.split("/").some((part) => part === "." || part === "..")) {
    throw new Error("pairing origin must not contain credentials, queries, fragments, encoded or traversing paths");
  }
  const prefix = url.pathname === "/" ? "" : url.pathname.endsWith("/") ? url.pathname.slice(0, -1) : url.pathname;
  if (prefix.endsWith("/") || prefix === "") return url.origin;
  return `${url.origin}${prefix}`;
}

function positive(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}
