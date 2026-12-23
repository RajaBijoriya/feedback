import nodemailer from 'nodemailer';
import type { Config } from './config';
export interface Mailer {
  send(to: string, subject: string, text: string): Promise<void>;
}
export function smtpMailer(config: Config): Mailer {
  if (config.mailTransport === 'disabled' || (config.mailTransport === 'smtp' && !config.smtp.host))
    return {
      async send() {
        throw new Error('Configure an email provider before signing in.');
      },
    };
  if (config.mailTransport === 'resend')
    return {
      async send(to, subject, text) {
        if (!config.resendApiKey) throw new Error('Configure RESEND_API_KEY before signing in.');
        const response = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${config.resendApiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ from: config.smtp.from, to: [to], subject, text }),
          signal: AbortSignal.timeout(15000),
          redirect: 'error',
        });
        // Provider error bodies can contain recipient details; do not log or forward them.
        if (!response.ok)
          throw new Error('Email delivery failed. Check the provider configuration.');
      },
    };
  const transport = nodemailer.createTransport({
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.secure,
    auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
    connectionTimeout: 10000,
    socketTimeout: 15000,
    requireTLS: config.nodeEnv === 'production' && !config.smtp.secure,
  });
  return {
    async send(to, subject, text) {
      await transport.sendMail({
        from: config.smtp.from,
        to,
        subject,
        text,
        disableFileAccess: true,
        disableUrlAccess: true,
      });
    },
  };
}
