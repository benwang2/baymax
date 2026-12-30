import { Logger } from "tslog";
import { getConfig, watchConfig } from "./src/config";
import { client, startBot, validateEnvironment } from "./src/bot";

const logger = new Logger({ name: "index" });

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------

// 0. Fail fast: required env vars (DISCORD_TOKEN, DISCORD_CLIENT_ID) must be set
validateEnvironment();

// 1. Load initial config (fails fast with a clear message if config.yaml is missing)
const config = getConfig();
logger.info(`Loaded config: ${config.bot.guilds.length} guild(s)`);

// 2. Optionally watch config.yaml for live changes (off by default; see oven-sh/bun#27667)
const watchEnabled = process.env.WATCH_CONFIG === "true" || process.env.WATCH_CONFIG === "1";
const configWatcher = watchEnabled ? watchConfig() : null;
if (watchEnabled) {
  logger.info("Config file watcher enabled (WATCH_CONFIG)");
}

// 3. Start the bot (connects to Discord gateway, loads decorators, syncs commands)
await startBot();

// 4. Graceful shutdown
let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  configWatcher?.close();
  await client.destroy();
  process.exit(0);
}

process.on("SIGINT", () => {
  void shutdown();
});
process.on("SIGTERM", () => {
  void shutdown();
});
