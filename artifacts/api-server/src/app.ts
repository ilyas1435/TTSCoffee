import express, { type Express } from "express";
import cors from "cors";
import pinoHttp from "pino-http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import router from "./routes";
import { logger } from "./lib/logger";

function normalizeBasePath(value: string | undefined): string {
  const trimmed = (value ?? "/").trim();
  if (!trimmed || trimmed === "/") return "/";
  const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLeading.endsWith("/") ? withLeading : `${withLeading}/`;
}

const basePath = normalizeBasePath(process.env["BASE_PATH"]);
const extraBasePaths = [...new Set(["/tts/", basePath])].filter(
  (prefix) => prefix !== "/",
);
const uiDistDir = process.env["UI_DIST_DIR"]
  ? path.resolve(process.env["UI_DIST_DIR"])
  : fileURLToPath(new URL("../../kitabsawt/dist/public", import.meta.url));
const uiIndexPath = path.join(uiDistDir, "index.html");
const uiAvailable = fs.existsSync(uiIndexPath);
const apiPrefixes = new Set(["/api"]);
for (const prefix of extraBasePaths) apiPrefixes.add(`${prefix}api`);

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

app.use("/api", router);
for (const prefix of extraBasePaths) app.use(`${prefix}api`, router);

if (uiAvailable) {
  const staticOptions = { index: false, maxAge: "1h" } as const;
  app.use(express.static(uiDistDir, staticOptions));
  for (const prefix of extraBasePaths) {
    app.use(prefix, express.static(uiDistDir, staticOptions));
  }

  app.use((req, res, next) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      next();
      return;
    }
    const requestPath = req.path;
    if (path.extname(requestPath) !== "") {
      next();
      return;
    }
    for (const prefix of apiPrefixes) {
      if (requestPath === prefix || requestPath.startsWith(`${prefix}/`)) {
        next();
        return;
      }
    }
    res.sendFile(uiIndexPath);
  });
} else {
  logger.warn({ uiDistDir }, "Built web UI not found; run the Vite build before starting the server");
}

export default app;
