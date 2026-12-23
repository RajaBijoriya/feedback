import { loadConfig } from './config';
import { createApp } from './app';
async function main() {
  const config = loadConfig(),
    { app } = await createApp(config, { logger: true });
  await app.listen({ host: config.host, port: config.port });
  const stop = () => {
    void app.close().then(() => process.exit(0));
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
main().catch(() => {
  console.error(
    'FeedbackHub could not start. Check server/.env, MongoDB connectivity, and the documented configuration. Connection secrets are intentionally not printed.',
  );
  process.exitCode = 1;
});
