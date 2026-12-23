import Redis from 'ioredis';
import crypto from 'crypto';

// Redis is optional: if it is down, every function here behaves like a cache miss
// and the app still works. ioredis keeps reconnecting in the background, so caching
// starts working again by itself once Redis is back.
const options = {
  maxRetriesPerRequest: 1,
  enableOfflineQueue: false, // Redis down? Fail right away instead of making the user wait
  commandTimeout: 2000, // Never let a slow Redis hold up a request for more than 2 seconds
  retryStrategy: (times: number) => Math.min(times * 500, 30_000), // Wait longer each time, max 30s
};

// Hosted Redis gives you one REDIS_URL (with the password in it); local Redis uses host + port
const redis = process.env.REDIS_URL
  ? new Redis(process.env.REDIS_URL, options)
  : new Redis({
      ...options,
      host: process.env.REDIS_HOST || '127.0.0.1',
      port: parseInt(process.env.REDIS_PORT || '6379', 10),
    });

// Log only when the state changes, not on every reconnect attempt
let warned = false;
redis.on('ready', () => {
  warned = false;
  console.log('✅ Redis connected — caching enabled');
});
redis.on('error', (err: Error) => {
  if (warned) return;
  warned = true;
  console.warn(`⚠️  Redis unavailable — caching disabled until it is back (${err.message})`);
});

// Everything that changes the AI's answer must be part of the cache key
export interface AnalysisInput {
  idea: string;
  audience: string;
  country: string;
}

// Same input (ignoring capital letters and extra spaces) always gives the same key
function getCacheKey({ idea, audience, country }: AnalysisInput): string {
  const normalized = [idea, audience, country].map((s) => s.trim().toLowerCase().replace(/\s+/g, ' '));
  const hash = crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
  return `analysis:${hash}`;
}

// Cache TTL: 24 hours (in seconds)
const CACHE_TTL = 60 * 60 * 24;

export async function getCachedAnalysis(input: AnalysisInput): Promise<any | null> {
  try {
    const cached = await redis.get(getCacheKey(input));
    console.log(`${cached ? '✅ Cache HIT' : '❌ Cache MISS'} for idea: "${input.idea.slice(0, 40)}..."`);
    return cached ? JSON.parse(cached) : null;
  } catch {
    return null; // Redis is down: treat it as a miss
  }
}

export async function setCachedAnalysis(input: AnalysisInput, result: any): Promise<void> {
  try {
    await redis.set(getCacheKey(input), JSON.stringify(result), 'EX', CACHE_TTL);
    console.log(`💾 Cached analysis for: "${input.idea.slice(0, 40)}..."`);
  } catch {
    // Caching is optional, so a failed save must not fail the request
  }
}
