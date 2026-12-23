import { z } from 'zod';
export const configSchema = z.object({
  nodeEnv: z.enum(['development', 'test', 'production']).default('development'),
  proxyHops: z.coerce.number().int().min(0).max(5).default(0),
  host: z.string().default('127.0.0.1'),
  port: z.coerce.number().int().min(0).max(65535).default(8787),
  mongoUri: z.string().min(1),
  database: z
    .string()
    .regex(/^[a-zA-Z0-9_-]+$/)
    .default('feedbackhub'),
  authSecret: z.string().min(32),
  sessionDays: z.coerce.number().int().min(1).max(90).default(30),
  extensionIds: z.array(z.string().regex(/^[a-p]{32}$/)).default([]),
  serverless: z.boolean().default(false),
  syncPollMs: z.number().int().min(1000).max(60000).default(10000),
  mailTransport: z.enum(['smtp', 'resend', 'disabled']).default('smtp'),
  resendApiKey: z.string().optional(),
  smtp: z.object({
    host: z.string().default(''),
    port: z.coerce.number().int().min(1).max(65535).default(587),
    secure: z.boolean().default(false),
    user: z.string().optional(),
    pass: z.string().optional(),
    from: z.string().min(1).default('FeedbackHub <onboarding@resend.dev>'),
  }),
  installUrl: z.string().url().optional(),
});
export type Config = z.infer<typeof configSchema>;
export function loadConfig(): Config {
  const e = process.env;
  const config = configSchema.parse({
    nodeEnv: e.NODE_ENV,
    host: e.HOST,
    proxyHops: e.TRUST_PROXY_HOPS,
    port: e.PORT,
    mongoUri: e.MONGODB_URI,
    database: e.MONGODB_DATABASE,
    authSecret: e.AUTH_SECRET,
    sessionDays: e.SESSION_DAYS,
    serverless: e.VERCEL === '1',
    mailTransport: e.MAIL_TRANSPORT,
    resendApiKey: e.RESEND_API_KEY,
    extensionIds: (e.EXTENSION_IDS || '')
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean),
    smtp: {
      host: e.SMTP_HOST,
      port: e.SMTP_PORT,
      secure: e.SMTP_SECURE === 'true',
      user: e.SMTP_USER || undefined,
      pass: e.SMTP_PASS || undefined,
      from: e.MAIL_FROM,
    },
    installUrl: e.EXTENSION_INSTALL_URL || undefined,
  });
  if (config.nodeEnv === 'production' && !config.extensionIds.length)
    throw new Error('Set EXTENSION_IDS before starting in production.');
  return config;
}
