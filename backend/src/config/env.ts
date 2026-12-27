import dotenv from 'dotenv'
import { z } from 'zod'

dotenv.config()

const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  APP_PORT: z.coerce.number().default(4000),
  FRONTEND_URL: z.string().url(),
  JWT_ACCESS_SECRET: z.string().refine((value) => value.trim().length >= 32 && value.trim() !== 'change-this-jwt-secret-at-least-32-chars', 'Set a random JWT signing secret of at least 32 characters.'),
  TOKEN_ENCRYPTION_KEY: z.string().min(32),
  SYSTEM_ADMIN_USER_ID: z.preprocess((value) => value === '' ? undefined : value, z.string().uuid().optional()),
  S3_ALLOWED_ENDPOINTS: z.string().default(''),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().default(900),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().default(30),
  MAX_UPLOAD_BYTES: z.coerce.number().int().nonnegative().default(5 * 1024 * 1024 * 1024),
  GOOGLE_DIRECT_UPLOADS: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  GOOGLE_REDIRECT_URI: z.preprocess((value) => typeof value === 'string' && value.trim() === '' ? undefined : value, z.string().trim().url().optional()),
  RECAPTCHA_SECRET_KEY: z.string().optional(),
})

export const env = envSchema.parse(process.env)
