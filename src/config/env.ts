import { z } from 'zod'
import dotenv from 'dotenv'

dotenv.config()

const envSchema = z.object({
  PORT: z.coerce.number().default(3030),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),

  // OmniRoute AI Gateway
  AI_GATEWAY_URL: z.url().default('https://ai.gateway.com/v1'),
  AI_GATEWAY_KEY: z.string().min(1, 'AI_GATEWAY_KEY is required'),
  AI_MODEL: z.string().default('auto/fast'),

  // Observability APIs (Tempo, Prometheus, Loki)
  PROMETHEUS_URL: z.url().default('http://prometheus:9090'),
  TEMPO_URL: z.url().default('http://tempo:3200'),
  LOKI_URL: z.url().default('http://loki:3100'),

  // Monitored Applications URLs
  PAYMENTS_GATEWAY_URL: z.string().default('https://payments.envolvati.com'),
  PAYMENTS_GATEWAY_HML_URL: z.string().default('https://hml-payments.envolvati.com'),
  SIGAPRO_API_URL: z.url().default('https://api.domain.com'),
  SIGAPRO_APP_URL: z.url().default('https://app.domain.com'),

  // Telegram Notifications
  TELEGRAM_BOT_TOKEN: z.string().min(1, 'TELEGRAM_BOT_TOKEN is required'),
  TELEGRAM_CHAT_ID: z.string().min(1, 'TELEGRAM_CHAT_ID is required'),
  TELEGRAM_THREAD_ID: z.string().optional(),
  TELEGRAM_RELEASES_THREAD_ID: z.string().default('284'),

  // Coolify Integration
  COOLIFY_API_URL: z.string().default('https://infra.sigapro.com/api/v1'),
  COOLIFY_API_TOKEN: z.string().optional(),
  COOLIFY_WEBHOOK_TOKEN: z.string().optional(),

  // GitHub Integration (PR Gatekeeper)
  GITHUB_TOKEN: z.string().optional(),
  GITHUB_WEBHOOK_SECRET: z.string().optional(),

  // Google APIs (Search Console & PageSpeed Insights)
  GOOGLE_APPLICATION_CREDENTIALS: z.string().optional(),
  GOOGLE_API_KEY: z.string().optional(),
  PAGESPEED_API_KEY: z.string().optional(),

  // Security & Threat Detection
  SSH_KNOWN_FINGERPRINTS: z.string().default(''),
  SSH_ALERT_ON_KNOWN_KEYS: z.coerce.boolean().default(false),
  HOST_LOG_PATH: z.string().default('/var/log/host'),
})

export type Env = z.infer<typeof envSchema>

export const env = envSchema.parse({
  PORT: process.env.PORT,
  NODE_ENV: process.env.NODE_ENV,
  AI_GATEWAY_URL: process.env.AI_GATEWAY_URL,
  AI_GATEWAY_KEY: process.env.AI_GATEWAY_KEY,
  AI_MODEL: process.env.AI_MODEL,
  PROMETHEUS_URL: process.env.PROMETHEUS_URL,
  TEMPO_URL: process.env.TEMPO_URL,
  LOKI_URL: process.env.LOKI_URL,
  PAYMENTS_GATEWAY_URL: process.env.PAYMENTS_GATEWAY_URL || 'https://payments.envolvati.com',
  PAYMENTS_GATEWAY_HML_URL:
    process.env.PAYMENTS_GATEWAY_HML_URL || 'https://hml-payments.envolvati.com',
  SIGAPRO_API_URL: process.env.SIGAPRO_API_URL,
  SIGAPRO_APP_URL: process.env.SIGAPRO_APP_URL,
  TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
  TELEGRAM_CHAT_ID: process.env.TELEGRAM_CHAT_ID,
  TELEGRAM_THREAD_ID: process.env.TELEGRAM_THREAD_ID,
  TELEGRAM_RELEASES_THREAD_ID: process.env.TELEGRAM_RELEASES_THREAD_ID || '284',
  COOLIFY_API_URL: process.env.COOLIFY_API_URL || 'https://infra.sigapro.com/api/v1',
  COOLIFY_API_TOKEN: process.env.COOLIFY_API_TOKEN,
  COOLIFY_WEBHOOK_TOKEN: process.env.COOLIFY_WEBHOOK_TOKEN,
  GITHUB_TOKEN: process.env.GITHUB_TOKEN,
  GITHUB_WEBHOOK_SECRET: process.env.GITHUB_WEBHOOK_SECRET,
  GOOGLE_APPLICATION_CREDENTIALS: process.env.GOOGLE_APPLICATION_CREDENTIALS,
  GOOGLE_API_KEY: process.env.GOOGLE_API_KEY,
  PAGESPEED_API_KEY: process.env.PAGESPEED_API_KEY || process.env.GOOGLE_API_KEY,
  SSH_KNOWN_FINGERPRINTS: process.env.SSH_KNOWN_FINGERPRINTS || '',
  SSH_ALERT_ON_KNOWN_KEYS: process.env.SSH_ALERT_ON_KNOWN_KEYS === 'true',
  HOST_LOG_PATH: process.env.HOST_LOG_PATH || '/var/log/host',
})
