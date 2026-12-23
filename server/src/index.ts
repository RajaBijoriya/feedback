import { z } from 'zod';
import { loadConfig } from './config';
import { createApp } from './app';

let stage = 'configuration';
async function main() {
  const config = loadConfig();
  stage = 'MongoDB connection, indexes or API initialization';
  const { app } = await createApp(config, { logger: true });
  stage = 'HTTP listener';
  await app.listen({ host: config.host, port: config.port });
  const stop = () => {
    void app.close().then(() => process.exit(0));
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

// Never log raw driver errors, connection strings or environment values.
function diagnosis(error: unknown): string {
  if (error instanceof z.ZodError) {
    const fields: Record<string, string> = {
      nodeEnv: 'NODE_ENV',
      
      host: 'HOST',
      port: 'PORT',
      proxyHops: 'TRUST_PROXY_HOPS',
      mongoUri: 'MONGODB_URI',
      database: 'MONGODB_DATABASE',
      authSecret: 'AUTH_SECRET (minimum 32 characters)',
      sessionDays: 'SESSION_DAYS',
      extensionIds: 'EXTENSION_IDS (32 lowercase letters a-p per ID)',
      mailTransport: 'MAIL_TRANSPORT',
      installUrl: 'EXTENSION_INSTALL_URL',
      'smtp.host': 'SMTP_HOST',
      'smtp.port': 'SMTP_PORT',
      'smtp.from': 'MAIL_FROM',
    };
    return (
      'Invalid or missing settings: ' +
      error.issues
        .map(
          (issue) =>
            fields[issue.path.filter((p) => typeof p === 'string').join('.')] ||
            'configuration field',
        )
        .join(', ')
    );
  }
  if (!(error instanceof Error)) return 'Unexpected startup failure.';
  if (error.message === 'Set EXTENSION_IDS before starting in production.') return error.message;
  const code = 'code' in error ? error.code : undefined;
  if (code === 18 || /authentication failed|bad auth/i.test(error.message))
    return 'Atlas authentication failed. Check database user, password encoding and authSource in MONGODB_URI.';
  if (code === 13 || /not authorized/i.test(error.message))
    return 'MongoDB permission denied. Check readWrite access on MONGODB_DATABASE.';
  if (code === 11000 || code === 85 || code === 86)
    return 'MongoDB index conflict or duplicate data. Inspect existing indexes and unique fields.';
  if (code === 'ENOTFOUND' || code === 'ENODATA' || /querySrv|queryTxt/i.test(error.message))
    return 'MongoDB DNS lookup failed. Check the Atlas hostname in MONGODB_URI and cluster status.';
  if (error.name === 'MongoParseError' || error.name === 'MongoInvalidArgumentError')
    return 'Invalid MongoDB configuration. Check MONGODB_URI syntax and encoded credentials.';
  if (error.name === 'MongoServerSelectionError' || error.name === 'MongoNetworkError')
    return 'MongoDB unreachable. Check Atlas IP access list, Render outbound ranges, cluster status and TLS.';
  if (stage === 'HTTP listener') return 'Check HOST and PORT.';
  return 'Unexpected startup failure.' + (typeof code === 'number' ? ' Error code ' + code : '');
}
main().catch((error: unknown) => {
  console.error('FeedbackHub could not start during ' + stage + '. ' + diagnosis(error));
  process.exit(1);
});
