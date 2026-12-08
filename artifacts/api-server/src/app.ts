import path from "node:path";
import { existsSync } from "node:fs";
import express, { type Express } from "express";
import cors from "cors";
import pinoHttp from "pino-http";
import router from "./routes";
import { logger } from "./lib/logger";

const app: Express = express();

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.text({ type: ["text/plain"] }));
// Preserve request bodies that standard parsers intentionally don't decode,
// such as multipart forms and binary uploads, so the proxy can forward them.
app.use(express.raw({ type: () => true, limit: "100mb" }));

app.use("/api", router);

// Serve the built frontend from this same server (needed on hosts like Render
// where the API and the static site share one origin).
const publicDir = path.resolve(process.cwd(), "artifacts/proxy-browser/dist/public");
if (existsSync(publicDir)) {
  app.use(express.static(publicDir));
  app.get(/^(?!\/api).*/, (_req, res) => {
    res.sendFile(path.join(publicDir, "index.html"));
  });
}

export default app;
