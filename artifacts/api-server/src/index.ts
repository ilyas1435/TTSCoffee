import app from "./app";
import { logger } from "./lib/logger";
import { resumeJobsOnStartup } from "./lib/jobRunner";

const rawPort = process.env["PORT"];

if (!rawPort) {
  throw new Error(
    "PORT environment variable is required but was not provided.",
  );
}

const port = Number(rawPort);

if (Number.isNaN(port) || port <= 0) {
  throw new Error(`Invalid PORT value: "${rawPort}"`);
}

const ports = new Set([port]);
const rawWebPort = process.env["WEB_PORT"];
if (rawWebPort) {
  const webPort = Number(rawWebPort);
  if (Number.isNaN(webPort) || webPort <= 0) {
    throw new Error(`Invalid WEB_PORT value: "${rawWebPort}"`);
  }
  ports.add(webPort);
}

let pending = ports.size;

for (const listenPort of ports) {
  const server = app.listen(listenPort, () => {
    logger.info({ port: listenPort }, "Server listening");
    pending -= 1;
    if (pending === 0) {
      // Re-queue any jobs that were mid-flight when the server last shut down
      resumeJobsOnStartup().catch((e) => logger.error({ err: e }, "Startup resume failed"));
    }
  });

  server.on("error", (err) => {
    logger.error({ err, port: listenPort }, "Error listening on port");
    process.exit(1);
  });
}
