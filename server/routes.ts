import type { Express, Request, Response } from "express";
import { createServer, type Server } from "http";
import { storage } from "./storage";
import { insertReservationSchema, insertBlogPostSchema } from "@shared/schema";
import { z } from "zod";
import {
  isAdminAuthConfigured,
  requireAdmin,
  requireBlogApiKey,
  requireMonitorToken,
  timingSafeEqualString,
} from "./auth";
import {
  loginRateLimiter,
  recordLoginFailure,
  recordLoginSuccess,
  rejectLockedLogin,
  reservationRateLimiter,
} from "./rate-limit";

const HONEYPOT_FIELD = "website";

function reservationLog(event: string, details: Record<string, unknown>): void {
  console.log(
    JSON.stringify({
      event,
      timestamp: new Date().toISOString(),
      ...details,
    }),
  );
}

async function notifyLindy(reservationData: {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  checkIn: string;
  rvType: string;
  rvLength: number;
  rvMake: string | null;
  rvModel: string | null;
  rvYear: string | null;
  slideOuts: number | null;
  powerService: string;
  waterHookup: boolean | null;
  sewerHookup: boolean | null;
  hasGenerator: boolean | null;
  generatorType: string | null;
  generatorWattage: number | null;
  specialRequests: string | null;
  emergencyContact1Name: string;
  emergencyContact1Relationship: string;
  emergencyContact1Phone: string;
  agreesToSmsMarketing: boolean;
  createdAt: Date | null;
}) {
  const lindyWebhookUrl = process.env.LINDY_WEBHOOK_URL;
  const lindySecret = process.env.LINDY_WEBHOOK_SECRET;

  reservationLog("lindy_webhook_attempt", {
    reservationId: reservationData.id,
    webhookConfigured: Boolean(lindyWebhookUrl),
  });

  if (!lindyWebhookUrl) {
    reservationLog("lindy_webhook_skipped", {
      reservationId: reservationData.id,
      reason: "not_configured",
    });
    return;
  }

  try {
    const webhookPayload = {
      event: "new_reservation",
      timestamp: new Date().toISOString(),
      data: {
        id: reservationData.id,
        name: `${reservationData.firstName} ${reservationData.lastName}`,
        email: reservationData.email,
        phone: reservationData.phone,
        checkIn: reservationData.checkIn,
        rvType: reservationData.rvType,
        rvLength: reservationData.rvLength,
        rvMake: reservationData.rvMake || "Not specified",
        rvModel: reservationData.rvModel || "Not specified",
        rvYear: reservationData.rvYear || "Not specified",
        slideOuts: reservationData.slideOuts || 0,
        powerService: reservationData.powerService,
        waterHookup: reservationData.waterHookup || false,
        sewerHookup: reservationData.sewerHookup || false,
        hasGenerator: reservationData.hasGenerator || false,
        generatorType: reservationData.generatorType || "None",
        generatorWattage: reservationData.generatorWattage || 0,
        specialRequests: reservationData.specialRequests || "None",
        emergencyContact: {
          name: reservationData.emergencyContact1Name,
          relationship: reservationData.emergencyContact1Relationship,
          phone: reservationData.emergencyContact1Phone,
        },
        smsOptIn: reservationData.agreesToSmsMarketing,
        submittedAt: reservationData.createdAt,
      },
    };

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };

    if (lindySecret) {
      headers["Authorization"] = `Bearer ${lindySecret}`;
    }

    const response = await fetch(lindyWebhookUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(webhookPayload),
    });

    reservationLog("lindy_webhook_result", {
      reservationId: reservationData.id,
      status: response.status,
      ok: response.ok,
    });
  } catch {
    reservationLog("lindy_webhook_error", {
      reservationId: reservationData.id,
      status: "error",
    });
  }
}

function honeypotTriggered(body: unknown): boolean {
  if (!body || typeof body !== "object") {
    return false;
  }
  const value = (body as Record<string, unknown>)[HONEYPOT_FIELD];
  return typeof value === "string" && value.trim() !== "";
}

export async function registerRoutes(app: Express): Promise<Server> {
  app.post(
    "/api/reservations",
    reservationRateLimiter,
    async (req, res) => {
      try {
        if (honeypotTriggered(req.body)) {
          reservationLog("reservation_rejected", {
            status: "honeypot",
          });
          res.status(201).json({
            message: "Reservation request submitted",
            id: "ignored",
            createdAt: new Date().toISOString(),
          });
          return;
        }

        const validatedData = insertReservationSchema.parse(req.body);
        const reservation = await storage.createReservation(validatedData);

        reservationLog("reservation_created", {
          reservationId: reservation.id,
          status: "created",
        });

        notifyLindy(reservation).catch(() => {
          reservationLog("lindy_webhook_error", {
            reservationId: reservation.id,
            status: "error",
          });
        });

        res.status(201).json({
          message: "Reservation request submitted",
          id: reservation.id,
          createdAt: reservation.createdAt,
        });
      } catch (error) {
        if (error instanceof z.ZodError) {
          res.status(400).json({
            message: "Validation error",
            errors: error.errors,
          });
        } else {
          reservationLog("reservation_create_failed", {
            status: "error",
          });
          res.status(500).json({
            message: "Failed to create reservation",
          });
        }
      }
    },
  );

  app.post(
    "/api/admin/login",
    loginRateLimiter,
    rejectLockedLogin,
    async (req: Request, res: Response) => {
      if (!isAdminAuthConfigured()) {
        res.status(503).json({ message: "Admin authentication is not configured" });
        return;
      }

      const password =
        typeof req.body?.password === "string" ? req.body.password : "";
      const expected = process.env.ADMIN_PASSWORD as string;

      if (!timingSafeEqualString(password, expected)) {
        recordLoginFailure(req);
        res.status(401).json({ message: "Invalid credentials" });
        return;
      }

      recordLoginSuccess(req);
      req.session.isAdmin = true;
      req.session.save((error) => {
        if (error) {
          res.status(500).json({ message: "Failed to create session" });
          return;
        }
        res.json({ authenticated: true });
      });
    },
  );

  app.post("/api/admin/logout", (req: Request, res: Response) => {
    req.session.destroy((error) => {
      if (error) {
        res.status(500).json({ message: "Failed to log out" });
        return;
      }
      res.clearCookie("evadale.sid");
      res.json({ authenticated: false });
    });
  });

  app.get("/api/admin/me", requireAdmin, (req: Request, res: Response) => {
    res.json({ authenticated: true });
  });

  app.get(
    "/api/monitor/reservations",
    requireMonitorToken,
    async (_req, res) => {
      try {
        const reservations = await storage.getReservations();
        const summaries = reservations.map((reservation) => ({
          id: reservation.id,
          createdAt: reservation.createdAt
            ? new Date(reservation.createdAt).toISOString()
            : null,
        }));

        res.json({
          count: summaries.length,
          latestCreatedAt: summaries[0]?.createdAt ?? null,
          reservations: summaries,
        });
      } catch (error) {
        res.status(500).json({
          message: "Failed to fetch reservation monitor data",
        });
      }
    },
  );

  app.get("/api/reservations", requireAdmin, async (req, res) => {
    try {
      const reservations = await storage.getReservations();
      res.json(reservations);
    } catch (error) {
      res.status(500).json({
        message: "Failed to fetch reservations",
      });
    }
  });

  app.get("/api/reservations/:id", requireAdmin, async (req, res) => {
    try {
      const reservation = await storage.getReservation(req.params.id);
      if (!reservation) {
        res.status(404).json({ message: "Reservation not found" });
        return;
      }
      res.json(reservation);
    } catch (error) {
      res.status(500).json({
        message: "Failed to fetch reservation",
      });
    }
  });

  app.delete("/api/reservations/:id", requireAdmin, async (req, res) => {
    try {
      const deleted = await storage.deleteReservation(req.params.id);
      if (!deleted) {
        res.status(404).json({ message: "Reservation not found" });
        return;
      }
      res.json({ message: "Reservation deleted successfully" });
    } catch (error) {
      res.status(500).json({
        message: "Failed to delete reservation",
      });
    }
  });

  app.get("/api/blog", async (req, res) => {
    try {
      const posts = await storage.getBlogPosts();
      res.json(posts);
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch blog posts" });
    }
  });

  app.get("/api/blog/:slug", async (req, res) => {
    try {
      const post = await storage.getBlogPostBySlug(req.params.slug);
      if (!post) {
        res.status(404).json({ message: "Blog post not found" });
        return;
      }
      res.json(post);
    } catch (error) {
      res.status(500).json({ message: "Failed to fetch blog post" });
    }
  });

  app.post("/api/blog", requireBlogApiKey, async (req, res) => {
    try {
      const data = insertBlogPostSchema.parse(req.body);
      const post = await storage.createBlogPost(data);
      res.status(201).json(post);
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(500).json({ message: "Failed to create blog post" });
      }
    }
  });

  app.put("/api/blog/:id", requireBlogApiKey, async (req, res) => {
    try {
      const updateSchema = insertBlogPostSchema.partial().omit({ publishedAt: true });
      const validatedData = updateSchema.parse(req.body);
      const updated = await storage.updateBlogPost(req.params.id, validatedData);
      if (!updated) {
        res.status(404).json({ message: "Blog post not found" });
        return;
      }
      res.json(updated);
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ message: "Validation error", errors: error.errors });
      } else {
        res.status(500).json({ message: "Failed to update blog post" });
      }
    }
  });

  app.delete("/api/blog/:id", requireBlogApiKey, async (req, res) => {
    try {
      const deleted = await storage.deleteBlogPost(req.params.id);
      if (!deleted) {
        res.status(404).json({ message: "Blog post not found" });
        return;
      }
      res.json({ message: "Blog post deleted successfully" });
    } catch (error) {
      res.status(500).json({ message: "Failed to delete blog post" });
    }
  });

  const httpServer = createServer(app);
  return httpServer;
}
