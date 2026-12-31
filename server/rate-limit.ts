import type { NextFunction, Request, Response } from "express";
import { rateLimit } from "express-rate-limit";

const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;
const LOGIN_FAILURE_LIMIT = 5;
const LOGIN_LOCKOUT_MS = 15 * 60 * 1000;

type LoginAttemptState = {
  failures: number;
  lockedUntil: number;
};

const loginAttempts = new Map<string, LoginAttemptState>();

function clientKey(req: Request): string {
  return req.ip || req.socket.remoteAddress || "unknown";
}

function pruneExpiredLockouts(now: number): void {
  for (const [key, state] of Array.from(loginAttempts.entries())) {
    if (state.lockedUntil > 0 && state.lockedUntil <= now && state.failures === 0) {
      loginAttempts.delete(key);
    }
  }
}

export function resetLoginLockouts(): void {
  loginAttempts.clear();
}

export function isLoginLocked(req: Request): boolean {
  const now = Date.now();
  pruneExpiredLockouts(now);
  const state = loginAttempts.get(clientKey(req));
  return Boolean(state && state.lockedUntil > now);
}

export function recordLoginFailure(req: Request): void {
  const now = Date.now();
  const key = clientKey(req);
  const current = loginAttempts.get(key) ?? { failures: 0, lockedUntil: 0 };

  if (current.lockedUntil > now) {
    return;
  }

  const failures = current.lockedUntil > 0 && current.lockedUntil <= now
    ? 1
    : current.failures + 1;

  loginAttempts.set(key, {
    failures,
    lockedUntil: failures >= LOGIN_FAILURE_LIMIT ? now + LOGIN_LOCKOUT_MS : 0,
  });
}

export function recordLoginSuccess(req: Request): void {
  loginAttempts.delete(clientKey(req));
}

export function rejectLockedLogin(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (!isLoginLocked(req)) {
    next();
    return;
  }

  res.status(429).json({
    message: "Too many login attempts. Try again later.",
  });
}

export const loginRateLimiter = rateLimit({
  windowMs: FIFTEEN_MINUTES_MS,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many login attempts. Try again later." },
});

export const reservationRateLimiter = rateLimit({
  windowMs: FIFTEEN_MINUTES_MS,
  max: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many reservation requests. Try again later." },
});
