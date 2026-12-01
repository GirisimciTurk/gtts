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
import { meRoutes } from "./routes/me.js";
import { presenceRoutes } from "./routes/presence.js";
import type { UserAuthOptions } from "./auth/user-token.js";

export interface AppDeps {
  /** CRM kullanıcı token'ı doğrulaması; yoksa CRM uç noktaları 503 döner. */
  userAuth?: UserAuthOptions | null;
}

export async function buildApp(db: Db, opts: FastifyServerOptions = {}, deps: AppDeps = {}) {
  const app = Fastify(opts).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  await app.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: { title: "GTTS Zaman Servisi", version: SERVICE_VERSION },
      servers: [{ url: "/api/v1" }],
      components: {
        securitySchemes: {
          crmKullanici: {
            type: "http",
            scheme: "bearer",
            bearerFormat: "JWT",
            description: "CRM'in oturumdaki kullanıcı için ürettiği kısa ömürlü JWT (en fazla 15 dk)",
          },
        },
      },
    },
    transform: jsonSchemaTransform,
  });

  await app.register(
    async (v1) => {
      await v1.register(healthRoutes(db));
      await v1.register(agentEventsRoutes(db));
      await v1.register(meRoutes(db, deps.userAuth ?? null));
      await v1.register(presenceRoutes(db, deps.userAuth ?? null));
    },
    { prefix: "/api/v1" },
  );

  return app;
}
