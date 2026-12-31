import express, { type Request, Response, NextFunction } from "express";
import { configureAuth } from "./auth";
import { registerRoutes } from "./routes";
import { configureSecurityHeaders } from "./security-headers";
import { setupVite, serveStatic, log } from "./vite";
import type { Server } from "http";

export async function createApp(options?: {
  serveClient?: boolean;
}): Promise<{ app: express.Express; server: Server }> {
  const app = express();
  configureSecurityHeaders(app);
  app.use(express.json({ limit: "32kb" }));
  app.use(express.urlencoded({ extended: false, limit: "32kb" }));
  configureAuth(app);

  app.use((req, res, next) => {
    const start = Date.now();
    const path = req.path;

    res.on("finish", () => {
      const duration = Date.now() - start;
      if (path.startsWith("/api")) {
        log(`${req.method} ${path} ${res.statusCode} in ${duration}ms`);
      }
    });

    next();
  });

  const server = await registerRoutes(app);

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    const status = err.status || err.statusCode || 500;
    const message =
      status === 413 ? "Request body too large" : err.message || "Internal Server Error";

    if (!res.headersSent) {
      res.status(status).json({ message });
    }
  });

  const serveClient = options?.serveClient ?? true;
  if (serveClient) {
    if (app.get("env") === "development") {
      await setupVite(app, server);
    } else {
      serveStatic(app);
    }
  }

  return { app, server };
}
