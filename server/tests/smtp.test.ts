import { it, expect } from 'vitest';
import { createLocalInbox } from '../scripts/local-inbox';
import { smtpMailer } from '../src/mail';
import { configSchema } from '../src/config';
it('delivers a real SMTP email into the localhost-only developer inbox', async () => {
  const inbox = await createLocalInbox({ smtpPort: 0, httpPort: 0 });
  try {
    const config = configSchema.parse({
      mongoUri: 'mongodb://127.0.0.1:27017',
      authSecret: 'test-secret-of-at-least-32-characters',
      smtp: { host: '127.0.0.1', port: inbox.smtpPort, from: 'feedbackhub@example.test' },
    });
    await smtpMailer(config).send(
      'reviewer@example.test',
      'Your FeedbackHub sign-in code',
      'Your FeedbackHub sign-in code is 123456.',
    );
    expect(inbox.messages).toHaveLength(1);
    expect(inbox.messages[0].to).toEqual(['reviewer@example.test']);
    expect(inbox.messages[0].raw).toContain('123456');
    const response = await fetch(`http://127.0.0.1:${inbox.httpPort}/api/messages`);
    expect(response.status).toBe(200);
    expect((await response.json()).length).toBe(1);
  } finally {
    await inbox.close();
  }
});
