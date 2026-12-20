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
});
