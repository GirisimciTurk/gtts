import { sql } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { HealthResponse } from "@gtts/api";
import type { Db } from "../db/client.js";

export const SERVICE_VERSION = "0.1.0";

export const healthRoutes = (db: Db): FastifyPluginAsyncZod =>
  async (app) => {
    app.get(
      "/health",
      { schema: { tags: ["sistem"], summary: "Servis ve veritabanı durumu", response: { 200: HealthResponse, 503: HealthResponse } } },
      async (_req, reply) => {
        let veritabani = true;
        try {
          await db.execute(sql`SELECT 1`);
        } catch {
          veritabani = false;
        }
        return reply
          .code(veritabani ? 200 : 503)
          .send({ durum: veritabani ? "ok" : "bozuk", veritabani, surum: SERVICE_VERSION, commit: process.env.GTTS_SURUM || null });
      },
    );
  };
