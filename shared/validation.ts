import { statuses, type FeedbackStatus } from './schema';
export function validateBody(body: string): string {
  const text = body.trim();
  if (!text) throw new Error('Write a comment before submitting.');
  if (text.length > 5000) throw new Error('Comments must be 5,000 characters or fewer.');
  return text;
}
export const allowedTypes = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'application/pdf',
  'text/plain',
];
export function validateFile(file: { type: string; size: number }) {
  if (!allowedTypes.includes(file.type))
    throw new Error('Use PNG, JPEG, WebP, GIF, PDF or plain text.');
  if (file.size > 10 * 1024 * 1024 || file.size === 0)
    throw new Error('Files must be between 1 byte and 10 MB.');
}
export function transition(from: FeedbackStatus, to: FeedbackStatus): boolean {
  return statuses.includes(from) && statuses.includes(to) && from !== to;
}
