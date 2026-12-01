import Fastify, { type FastifyServerOptions } from "fastify";
import swagger from "@fastify/swagger";
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import type { Db } from "./db/client.js";
import { agentEventsRoutes } from "./routes/agent-events.js";
import { healthRoutes, SERVICE_VERSION } from "./routes/health.js";

export async function buildApp(db: Db, opts: FastifyServerOptions = {}) {
  const app = Fastify(opts).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await app.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: { title: "GTTS Zaman Servisi", version: SERVICE_VERSION },
      servers: [{ url: "/api/v1" }],
    },
    transform: jsonSchemaTransform,
  });

  await app.register(
    async (v1) => {
      await v1.register(healthRoutes(db));
      await v1.register(agentEventsRoutes(db));
    },
    { prefix: "/api/v1" },
  );

  return app;
}
