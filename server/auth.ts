import { randomBytes, timingSafeEqual } from "crypto";
import type { Express, NextFunction, Request, Response } from "express";
import session from "express-session";
import createMemoryStore from "memorystore";

const MemoryStore = createMemoryStore(session);

declare module "express-session" {
  interface SessionData {
    isAdmin?: boolean;
  }
}

export function timingSafeEqualString(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left, "utf8");
  const rightBuffer = Buffer.from(right, "utf8");

  if (leftBuffer.length !== rightBuffer.length) {
    timingSafeEqual(leftBuffer, leftBuffer);
    return false;
  }

  return timingSafeEqual(leftBuffer, rightBuffer);
}

export function isAdminAuthConfigured(): boolean {
  return Boolean(process.env.ADMIN_PASSWORD && process.env.ADMIN_SESSION_SECRET);
}

export function configureAuth(app: Express): void {
  app.set("trust proxy", 1);

  const sessionSecret =
    process.env.ADMIN_SESSION_SECRET || randomBytes(32).toString("hex");

  app.use(
    session({
      name: "evadale.sid",
      secret: sessionSecret,
      store: new MemoryStore({ checkPeriod: 86400000 }),
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        sameSite: "lax",
        secure: process.env.NODE_ENV === "production",
        maxAge: 12 * 60 * 60 * 1000,
      },
    }),
  );
}

export function requireAdmin(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (!isAdminAuthConfigured()) {
    res.status(503).json({ message: "Admin authentication is not configured" });
    return;
  }

  if (!req.session?.isAdmin) {
    res.status(401).json({ message: "Authentication required" });
    return;
  }

  next();
}

export function requireMonitorToken(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const expected = process.env.MONITOR_API_TOKEN;
  if (!expected) {
    res.status(503).json({ message: "Monitor API token is not configured" });
    return;
  }

  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    res.status(401).json({ message: "Authentication required" });
    return;
  }

  const token = authHeader.slice("Bearer ".length);
  if (!timingSafeEqualString(token, expected)) {
    res.status(401).json({ message: "Authentication required" });
    return;
  }

  next();
}

export function requireBlogApiKey(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const apiKey = process.env.BLOG_API_KEY;
  if (!apiKey) {
    res.status(503).json({ message: "Blog API key not configured" });
    return;
  }

  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    res.status(401).json({
      message: "Missing or invalid Authorization header. Use: Bearer <API_KEY>",
    });
    return;
  }

  const token = authHeader.slice("Bearer ".length);
  if (!timingSafeEqualString(token, apiKey)) {
    res.status(401).json({ message: "Invalid API key" });
    return;
  }

  next();
}
