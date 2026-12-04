import { APP_NAME } from "./branding.js";

const startedAt = Date.now();
console.log(`${APP_NAME} process started`);

const { createApp } = await import("./create-app.js");
const { loadConfig } = await import("./config.js");

const config = loadConfig();
const { ownerSetupProblem } = await import("./demo-seed.js");
const ownerProblem = ownerSetupProblem(config);
if (ownerProblem) {
  console.error(ownerProblem);
  process.exit(1);
}
const app = await createApp(config);
const { startServerTimers } = await import("./maintenance.js");
const server = app.listen(config.port, "0.0.0.0", () => {
  console.log(`${APP_NAME} is running at ${config.publicBaseUrl} (port ${config.port}, ${Date.now() - startedAt}ms)`);
  startServerTimers({ db: app.locals.db, mail: app.locals.mail, config });
});
server.on("error", (error) => {
  console.error(`${APP_NAME} could not listen on port ${config.port}: ${error.message}`);
  process.exit(1);
});
