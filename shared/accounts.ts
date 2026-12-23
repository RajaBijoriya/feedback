import { z } from 'zod';
export const usernameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9_-]{2,31}$/);
export const accountSchema = z
  .object({
    username: usernameSchema,
    password: z.string().min(15).max(256),
    register: z.boolean(),
    name: z.string().trim().min(1).max(80).optional(),
  })
  .refine((v) => !v.register || !!v.name);
// An internal identifier for existing membership records, never a mail destination.
export const accountSuffix = '@users.invalid';
export function accountId(username: string) {
  return usernameSchema.parse(username) + accountSuffix;
}
export function accountLabel(id: string) {
  return id.endsWith(accountSuffix) ? '@' + id.slice(0, -accountSuffix.length) : id;
}
