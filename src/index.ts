import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import OAuthProvider from "@cloudflare/workers-oauth-provider";

const BASE = "https://intervals.icu/api/v1";

const STREAM_TYPES = ["time", "distance", "heartrate", "watts", "cadence", "altitude", "velocity_smooth", "latlng"];

type Stream = { type: string; data?: (number | null)[]; data2?: (number | null)[] };
type Activity = { id: string; start_date_local: string; type: string; distance?: number; stream_types?: string[] };

export class MyMCP extends McpAgent {
  server = new McpServer({ name: "Intervals.icu", version: "1.0.0" });

  private authHeader() {
    return `Basic ${btoa(`API_KEY:${this.env.INTERVALS_API_KEY}`)}`;
  }

  private async icu(path: string, init: RequestInit = {}) {
    const res = await fetch(`${BASE}${path}`, {
      ...init,
      headers: { ...init.headers, Authorization: this.authHeader(), "Content-Type": "application/json" },
    });
    if (!res.ok) throw new Error(`intervals.icu ${res.status}: ${await res.text()}`);
    const text = await res.text();
    if (!text) return { ok: true };
    try {
      return JSON.parse(text);
    } catch {
      return { ok: true, raw: text };
    }
  }

  private async streams(id: string, types: string[], points: number) {
    const raw = (await this.icu(`/activity/${id}/streams.json?types=${types.join(",")}`)) as Stream[];
    const length = Math.max(0, ...raw.map((s) => s.data?.length ?? 0));
    const count = Math.min(points, length);
    const index = Array.from({ length: count }, (_, i) =>
      count === 1 ? 0 : Math.round((i * (length - 1)) / (count - 1)),
    );
    const out: Record<string, unknown[]> = {};
    for (const s of raw) {
      if (!s.data?.length) continue;
      // Intervals.icu keeps latitude in data and longitude in data2.
      out[s.type] =
        s.type === "latlng"
          ? index.map((i) => (s.data![i] == null || s.data2?.[i] == null ? null : [s.data![i], s.data2[i]]))
          : index.map((i) => s.data![i] ?? null);
    }
    return out;
  }

  async init() {
    const athlete = this.env.INTERVALS_ATHLETE_ID;

    this.server.tool(
      "getRecentActivities",
      { days: z.number().optional().describe("Days back, default 14") },
      async ({ days = 14 }) => {
        const oldest = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
        const data = await this.icu(`/athlete/${athlete}/activities?oldest=${oldest}`);
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "getWellness",
      { days: z.number().optional().describe("Days back, default 7") },
      async ({ days = 7 }) => {
        const oldest = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
        const data = await this.icu(`/athlete/${athlete}/wellness?oldest=${oldest}`);
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "getActivityStreams",
      "Measurements through one activity (heart rate, watts, pace, altitude, GPS), evenly thinned to a number of points.",
      {
        activityId: z.string().regex(/^i?\d+$/).describe("Activity ID from getRecentActivities, e.g. i230310032"),
        points: z.number().int().min(10).max(2000).optional().describe("Points to return, default 400"),
      },
      { readOnlyHint: true },
      async ({ activityId, points = 400 }) => {
        const data = await this.streams(activityId, STREAM_TYPES, points);
        return { content: [{ type: "text", text: JSON.stringify({ activityId, ...data }) }] };
      },
    );

    this.server.tool(
      "getRecentRoutes",
      "GPS routes for recent activities, thinned to a number of points per route. At most 30 routes.",
      {
        days: z.number().int().min(1).max(90).optional().describe("Days back, default 30"),
        points: z.number().int().min(10).max(300).optional().describe("Points per route, default 120"),
      },
      { readOnlyHint: true },
      async ({ days = 30, points = 120 }) => {
        const oldest = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
        const all = (await this.icu(`/athlete/${athlete}/activities?oldest=${oldest}`)) as Activity[];
        const withGps = all.filter((a) => a.stream_types?.includes("latlng") && (a.distance ?? 0) > 1500);
        const routes = [];
        for (let i = 0; i < Math.min(withGps.length, 30); i += 5) {
          const batch = withGps.slice(i, Math.min(i + 5, 30));
          routes.push(
            ...(await Promise.all(
              batch.map(async (a) => {
                const base = { id: a.id, start: a.start_date_local, type: a.type };
                try {
                  const s = await this.streams(a.id, ["latlng"], points);
                  return { ...base, latlng: s.latlng ?? [] };
                } catch {
                  return { ...base, latlng: [], failed: true };
                }
              }),
            )),
          );
        }
        return { content: [{ type: "text", text: JSON.stringify({ routes, truncated: withGps.length > 30 }) }] };
      },
    );

    this.server.tool(
      "listUpcomingEvents",
      { days: z.number().optional().describe("Days ahead, default 14") },
      async ({ days = 14 }) => {
        const today = new Date().toISOString().slice(0, 10);
        const newest = new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
        const data = await this.icu(`/athlete/${athlete}/events?oldest=${today}&newest=${newest}`);
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "createWorkout",
      {
        date: z.string().describe("YYYY-MM-DD"),
        name: z.string(),
        type: z.string().describe("Run, Ride, Swim, etc."),
        description: z.string().describe("Structured steps, e.g. '- 10m Z2\\n- 6x800m Z4, 400m Z1 jog\\n- 10m Z2'"),
      },
      async ({ date, name, type, description }) => {
        const data = await this.icu(`/athlete/${athlete}/events`, {
          method: "POST",
          body: JSON.stringify({ start_date_local: `${date}T00:00:00`, category: "WORKOUT", type, name, description }),
        });
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "updateWorkout",
      {
        eventId: z.number().describe("Event ID from listUpcomingEvents"),
        date: z.string().optional().describe("YYYY-MM-DD"),
        name: z.string().optional(),
        type: z.string().optional(),
        description: z.string().optional(),
      },
      async ({ eventId, date, name, type, description }) => {
        const body: Record<string, unknown> = {};
        if (date) body.start_date_local = `${date}T00:00:00`;
        if (name) body.name = name;
        if (type) body.type = type;
        if (description) body.description = description;
        const data = await this.icu(`/athlete/${athlete}/events/${eventId}`, {
          method: "PUT",
          body: JSON.stringify(body),
        });
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );

    this.server.tool(
      "deleteEvent",
      { eventId: z.number().describe("Event ID from listUpcomingEvents") },
      async ({ eventId }) => {
        const data = await this.icu(`/athlete/${athlete}/events/${eventId}`, { method: "DELETE" });
        return { content: [{ type: "text", text: JSON.stringify(data) }] };
      },
    );
  }
}

function loginPage(state: string, error: string) {
  return `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Intervals.icu MCP</title>
  <body style="font-family:system-ui;max-width:20rem;margin:4rem auto">
  <h2>Intervals.icu MCP</h2>
  <p style="color:#c00">${error}</p>
  <form method="post">
    <input type="hidden" name="state" value="${state}">
    <input type="password" name="password" placeholder="Password" autofocus
           style="width:100%;padding:.5rem;margin-bottom:.5rem">
    <button style="width:100%;padding:.5rem">Authorize</button>
  </form></body>`;
}

const defaultHandler = {
  async fetch(request: Request, env: any) {
    const url = new URL(request.url);
    if (url.pathname !== "/authorize") return new Response("Not found", { status: 404 });
    const html = { "content-type": "text/html;charset=utf-8" };

    if (request.method === "GET") {
      const info = await env.OAUTH_PROVIDER.parseAuthRequest(request);
      return new Response(loginPage(btoa(JSON.stringify(info)), ""), { headers: html });
    }

    const body = await request.formData();
    const state = String(body.get("state") ?? "");
    if (String(body.get("password")) !== env.MCP_PASSWORD) {
      return new Response(loginPage(state, "Wrong password"), { status: 401, headers: html });
    }

    const info = JSON.parse(atob(state));
    const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
      request: info,
      userId: "owner",
      metadata: {},
      scope: info.scope ?? [],
      props: {},
    });
    return Response.redirect(redirectTo, 302);
  },
};

export default new OAuthProvider({
  apiRoute: "/mcp",
  apiHandler: MyMCP.serve("/mcp") as any,
  defaultHandler: defaultHandler as any,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
});
