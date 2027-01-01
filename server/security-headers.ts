import type { Express } from "express";
import helmet from "helmet";

const isProduction = process.env.NODE_ENV === "production";

export function configureSecurityHeaders(app: Express): void {
  app.disable("x-powered-by");

  app.use(
    helmet({
      contentSecurityPolicy: isProduction
        ? {
            useDefaults: true,
            directives: {
              defaultSrc: ["'self'"],
              baseUri: ["'self'"],
              formAction: ["'self'"],
              frameAncestors: ["'none'"],
              objectSrc: ["'none'"],
              scriptSrc: ["'self'"],
              styleSrc: ["'self'", "'unsafe-inline'"],
              fontSrc: ["'self'"],
              imgSrc: ["'self'", "data:", "blob:", "https://images.unsplash.com"],
              connectSrc: ["'self'"],
              frameSrc: [
                "https://maps.google.com",
                "https://www.google.com",
              ],
              upgradeInsecureRequests: [],
            },
          }
        : false,
      crossOriginEmbedderPolicy: false,
      frameguard: { action: "deny" },
      referrerPolicy: { policy: "strict-origin-when-cross-origin" },
      hsts: isProduction
        ? { maxAge: 15552000, includeSubDomains: true }
        : false,
    }),
  );

  app.use((_req, res, next) => {
    res.setHeader(
      "Permissions-Policy",
      "camera=(), microphone=(), geolocation=()",
    );
    next();
  });
}
