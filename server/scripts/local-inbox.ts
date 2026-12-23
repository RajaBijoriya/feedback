import { SMTPServer } from 'smtp-server';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
export async function createLocalInbox(options: { smtpPort?: number; httpPort?: number } = {}) {
  if (process.env.NODE_ENV === 'production')
    throw new Error('The local test inbox cannot run in production.');
  const messages: { id: string; to: string[]; receivedAt: string; raw: string }[] = [];
  const smtp = new SMTPServer({
    authOptional: true,
    disabledCommands: ['AUTH', 'STARTTLS'],
    onData(stream, session, callback) {
      let bytes = 0;
      const chunks: Buffer[] = [];
      stream.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes <= 256 * 1024) chunks.push(chunk);
      });
      stream.on('end', () => {
        if (bytes > 256 * 1024) {
          callback(new Error('Local inbox message limit is 256 KB.'));
          return;
        }
        messages.unshift({
          id: randomUUID(),
          to: session.envelope.rcptTo.map((to) => to.address),
          receivedAt: new Date().toISOString(),
          raw: Buffer.concat(chunks).toString('utf8'),
        });
        messages.splice(100);
        callback();
      });
      stream.on('error', callback);
    },
  });
  const page =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>FeedbackHub · Local test inbox</title><style>body{font:14px system-ui;background:#f7f7fa;color:#292537;max-width:1000px;padding:30px;margin:auto}h1{font-size:24px}article{background:white;border:1px solid #ded6ed;border-radius:9px;padding:18px;margin:16px 0}pre{white-space:pre-wrap;overflow-wrap:anywhere}button{padding:10px 16px;background:#6c4ce4;color:white;border:0;border-radius:7px;cursor:pointer}.notice{background:#eee7ff;padding:14px;border-radius:8px}</style></head><body><h1>FeedbackHub local test inbox</h1><p class="notice">Development only · Messages are captured on this computer, not delivered to real email accounts. Use production SMTP for clients.</p><button id="refresh">Refresh inbox</button><div id="messages"></div><script src="/inbox.js"></script></body></html>';
  const script =
    "async function load(){const items=await(await fetch('/api/messages',{cache:'no-store'})).json();const root=document.querySelector('#messages');root.replaceChildren();if(!items.length){root.textContent='No messages yet. Request a sign-in code from FeedbackHub Settings.';}for(const item of items){const article=document.createElement('article');const heading=document.createElement('h2');heading.textContent=item.to.join(', ');const time=document.createElement('p');time.textContent=new Date(item.receivedAt).toLocaleString();const pre=document.createElement('pre');pre.textContent=item.raw;article.append(heading,time,pre);root.append(article);}}document.querySelector('#refresh').addEventListener('click',load);load();";
  const http = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    );
    if (req.method !== 'GET') {
      res.writeHead(405).end();
      return;
    }
    if (req.url === '/api/messages') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(messages));
      return;
    }
    if (req.url === '/inbox.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' }).end(script);
      return;
    }
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve, reject) => {
    smtp.once('error', reject);
    smtp.listen(options.smtpPort ?? 1025, '127.0.0.1', resolve);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      http.once('error', reject);
      http.listen(options.httpPort ?? 8025, '127.0.0.1', resolve);
    });
  } catch (e) {
    await new Promise<void>((resolve) => smtp.close(resolve));
    throw e;
  }
  const smtpAddress = smtp.server.address(),
    httpAddress = http.address();
  if (
    !smtpAddress ||
    typeof smtpAddress === 'string' ||
    !httpAddress ||
    typeof httpAddress === 'string'
  )
    throw new Error('Local inbox did not start.');
  return {
    smtpPort: smtpAddress.port,
    httpPort: httpAddress.port,
    messages,
    async close() {
      await Promise.all([
        new Promise<void>((resolve) => smtp.close(resolve)),
        new Promise<void>((resolve, reject) => http.close((e) => (e ? reject(e) : resolve()))),
      ]);
    },
  };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  createLocalInbox()
    .then((inbox) => {
      console.log(
        `Local test email inbox: http://127.0.0.1:${inbox.httpPort} · SMTP 127.0.0.1:${inbox.smtpPort}. No external email delivery.`,
      );
      const stop = () => {
        void inbox.close().then(() => process.exit(0));
      };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    })
    .catch(() => {
      console.error(
        'Could not start the local inbox. Check whether ports 1025 and 8025 are already in use.',
      );
      process.exitCode = 1;
    });
}
