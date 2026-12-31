import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL ??=
  "postgresql://evadale:evadale@127.0.0.1:5432/evadale";
process.env.ADMIN_PASSWORD = "test-admin-password";
process.env.ADMIN_SESSION_SECRET = "test-admin-session-secret";
process.env.MONITOR_API_TOKEN = "test-monitor-token";

const sampleReservation = {
  firstName: "Pat",
  lastName: "Guest",
  email: "pat.guest@example.com",
  phone: "4095550100",
  mailingAddress: "123 Hidden Lane, Evadale, TX",
  checkIn: "2026-12-21",
  numberOfGuests: 2,
  emergencyContact1Name: "Alex Guest",
  emergencyContact1Relationship: "Spouse",
  emergencyContact1Phone: "4095550199",
  rvType: "travel-trailer",
  rvLength: 28,
  rvMake: "Airstream",
  rvModel: "Flying Cloud",
  rvYear: "2018",
  slideOuts: 1,
  powerService: "30amp",
  waterHookup: true,
  sewerHookup: true,
  hasGenerator: false,
  specialRequests: "Quiet site please",
  agreesToTerms: true,
  agreesToRules: true,
  agreesToLiabilityWaiver: true,
  agreesToSmsMarketing: true,
};

const piiNeedles = [
  "Pat",
  "Guest",
  "pat.guest@example.com",
  "4095550100",
  "Hidden Lane",
  "Alex Guest",
  "4095550199",
  "Quiet site please",
];

function cookieHeader(response: Response): string {
  const cookies =
    typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : [];
  return cookies.map((cookie) => cookie.split(";")[0]).join("; ");
}

function assertNoPii(payload: unknown) {
  const serialized = JSON.stringify(payload);
  for (const needle of piiNeedles) {
    assert.equal(
      serialized.includes(needle),
      false,
      `Response leaked PII value: ${needle}`,
    );
  }
}

describe("reservation and admin security", () => {
  let server: Server;
  let baseUrl: string;

  before(async () => {
    const { createApp } = await import("./app");
    const created = await createApp({ serveClient: false });
    server = created.server;
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  test("unauthenticated reservation reads and deletes are rejected", async () => {
    const list = await fetch(`${baseUrl}/api/reservations`);
    assert.equal(list.status, 401);

    const single = await fetch(`${baseUrl}/api/reservations/does-not-exist`);
    assert.equal(single.status, 401);

    const del = await fetch(`${baseUrl}/api/reservations/does-not-exist`, {
      method: "DELETE",
    });
    assert.equal(del.status, 401);

    const me = await fetch(`${baseUrl}/api/admin/me`);
    assert.equal(me.status, 401);
  });

  test("public POST /api/reservations succeeds and returns no other guest records", async () => {
    const response = await fetch(`${baseUrl}/api/reservations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(sampleReservation),
    });
    assert.equal(response.status, 201);
    const body = await response.json();
    assert.equal(typeof body.id, "string");
    assert.equal(body.message, "Reservation request submitted");
    assert.equal("email" in body, false);
    assert.equal("firstName" in body, false);
    assert.equal("emergencyContact1Name" in body, false);
    assert.equal(Array.isArray(body), false);
    assertNoPii(body);
  });

  test("admin login unlocks reservation list and delete", async () => {
    const created = await fetch(`${baseUrl}/api/reservations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...sampleReservation,
        email: "admin-flow@example.com",
      }),
    });
    assert.equal(created.status, 201);
    const createdBody = await created.json();

    const badLogin = await fetch(`${baseUrl}/api/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "wrong-password" }),
    });
    assert.equal(badLogin.status, 401);

    const login = await fetch(`${baseUrl}/api/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: process.env.ADMIN_PASSWORD }),
    });
    assert.equal(login.status, 200);
    const cookie = cookieHeader(login);
    assert.match(cookie, /evadale\.sid=/);
    const setCookie = login.headers.getSetCookie?.()[0] ?? "";
    assert.match(setCookie.toLowerCase(), /httponly/);
    assert.match(setCookie.toLowerCase(), /samesite=lax/);

    const me = await fetch(`${baseUrl}/api/admin/me`, {
      headers: { cookie },
    });
    assert.equal(me.status, 200);

    const list = await fetch(`${baseUrl}/api/reservations`, {
      headers: { cookie },
    });
    assert.equal(list.status, 200);
    const reservations = await list.json();
    assert.equal(Array.isArray(reservations), true);
    assert.equal(
      reservations.some((row: { id: string }) => row.id === createdBody.id),
      true,
    );

    const single = await fetch(
      `${baseUrl}/api/reservations/${createdBody.id}`,
      { headers: { cookie } },
    );
    assert.equal(single.status, 200);

    const del = await fetch(`${baseUrl}/api/reservations/${createdBody.id}`, {
      method: "DELETE",
      headers: { cookie },
    });
    assert.equal(del.status, 200);

    const logout = await fetch(`${baseUrl}/api/admin/logout`, {
      method: "POST",
      headers: { cookie },
    });
    assert.equal(logout.status, 200);

    const afterLogout = await fetch(`${baseUrl}/api/reservations`, {
      headers: { cookie },
    });
    assert.equal(afterLogout.status, 401);
  });

  test("admin routes fail closed when ADMIN_PASSWORD is unset", async () => {
    const originalPassword = process.env.ADMIN_PASSWORD;
    delete process.env.ADMIN_PASSWORD;
    try {
      const login = await fetch(`${baseUrl}/api/admin/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: "anything" }),
      });
      assert.equal(login.status, 503);

      const list = await fetch(`${baseUrl}/api/reservations`);
      assert.equal(list.status, 503);
    } finally {
      process.env.ADMIN_PASSWORD = originalPassword;
    }
  });

  test("monitor endpoint requires a bearer token and returns only non-PII fields", async () => {
    const created = await fetch(`${baseUrl}/api/reservations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...sampleReservation,
        email: "monitor-flow@example.com",
      }),
    });
    assert.equal(created.status, 201);

    const originalToken = process.env.MONITOR_API_TOKEN;
    delete process.env.MONITOR_API_TOKEN;
    try {
      const unset = await fetch(`${baseUrl}/api/monitor/reservations`, {
        headers: { Authorization: "Bearer test-monitor-token" },
      });
      assert.equal(unset.status, 503);
    } finally {
      process.env.MONITOR_API_TOKEN = originalToken;
    }

    const missing = await fetch(`${baseUrl}/api/monitor/reservations`);
    assert.equal(missing.status, 401);

    const wrong = await fetch(`${baseUrl}/api/monitor/reservations`, {
      headers: { Authorization: "Bearer wrong-token" },
    });
    assert.equal(wrong.status, 401);

    const ok = await fetch(`${baseUrl}/api/monitor/reservations`, {
      headers: {
        Authorization: `Bearer ${process.env.MONITOR_API_TOKEN}`,
      },
    });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(typeof body.count, "number");
    assert.ok(body.count >= 1);
    assert.equal(typeof body.latestCreatedAt, "string");
    assert.equal(Array.isArray(body.reservations), true);
    for (const row of body.reservations) {
      assert.deepEqual(Object.keys(row).sort(), ["createdAt", "id"]);
    }
    assert.deepEqual(Object.keys(body).sort(), [
      "count",
      "latestCreatedAt",
      "reservations",
    ]);
    assertNoPii(body);
  });

  test("security headers are present and X-Powered-By is removed", async () => {
    const response = await fetch(`${baseUrl}/api/admin/me`);
    assert.equal(response.headers.get("x-powered-by"), null);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("x-frame-options"), "DENY");
    assert.equal(
      response.headers.get("referrer-policy"),
      "strict-origin-when-cross-origin",
    );
  });

  test("reservation validation rejects oversized and out-of-range fields", async () => {
    const tooLong = await fetch(`${baseUrl}/api/reservations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "203.0.113.10",
      },
      body: JSON.stringify({
        ...sampleReservation,
        firstName: "A".repeat(200),
      }),
    });
    assert.equal(tooLong.status, 400);

    const badGuests = await fetch(`${baseUrl}/api/reservations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "203.0.113.10",
      },
      body: JSON.stringify({
        ...sampleReservation,
        numberOfGuests: -3,
      }),
    });
    assert.equal(badGuests.status, 400);
  });

  test("honeypot submissions do not create a reservation", async () => {
    const before = await fetch(`${baseUrl}/api/monitor/reservations`, {
      headers: { Authorization: `Bearer ${process.env.MONITOR_API_TOKEN}` },
    });
    const beforeBody = await before.json();

    const response = await fetch(`${baseUrl}/api/reservations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "203.0.113.11",
      },
      body: JSON.stringify({
        ...sampleReservation,
        email: "honeypot@example.com",
        website: "https://spam.example",
      }),
    });
    assert.equal(response.status, 201);

    const after = await fetch(`${baseUrl}/api/monitor/reservations`, {
      headers: { Authorization: `Bearer ${process.env.MONITOR_API_TOKEN}` },
    });
    const afterBody = await after.json();
    assert.equal(afterBody.count, beforeBody.count);
  });

  test("reservation create logs no guest PII", async () => {
    const lines: string[] = [];
    const originalLog = console.log;
    const originalError = console.error;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    console.error = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };

    try {
      const response = await fetch(`${baseUrl}/api/reservations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": "203.0.113.12",
        },
        body: JSON.stringify({
          ...sampleReservation,
          email: "log-check@example.com",
        }),
      });
      assert.equal(response.status, 201);
      const body = await response.json();
      const joined = lines.join("\n");
      for (const needle of [...piiNeedles, "log-check@example.com"]) {
        assert.equal(
          joined.includes(needle),
          false,
          `Server logs leaked PII value: ${needle}`,
        );
      }
      assert.equal(joined.includes(body.id), true);
    } finally {
      console.log = originalLog;
      console.error = originalError;
    }
  });

  test("reservation submissions are rate limited per IP", async () => {
    const ip = "203.0.113.20";
    let lastStatus = 0;
    for (let i = 0; i < 9; i += 1) {
      const response = await fetch(`${baseUrl}/api/reservations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": ip,
        },
        body: JSON.stringify({
          ...sampleReservation,
          email: `rate-${i}@example.com`,
        }),
      });
      lastStatus = response.status;
      if (i < 8) {
        assert.equal(response.status, 201);
      }
    }
    assert.equal(lastStatus, 429);
  });

  test("admin login locks out after repeated failures", async () => {
    const ip = "203.0.113.30";
    for (let i = 0; i < 5; i += 1) {
      const failed = await fetch(`${baseUrl}/api/admin/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Forwarded-For": ip,
        },
        body: JSON.stringify({ password: "wrong-password" }),
      });
      assert.equal(failed.status, 401);
    }

    const locked = await fetch(`${baseUrl}/api/admin/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": ip,
      },
      body: JSON.stringify({ password: process.env.ADMIN_PASSWORD }),
    });
    assert.equal(locked.status, 429);

    const otherIp = await fetch(`${baseUrl}/api/admin/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Forwarded-For": "203.0.113.31",
      },
      body: JSON.stringify({ password: process.env.ADMIN_PASSWORD }),
    });
    assert.equal(otherIp.status, 200);
  });
});
