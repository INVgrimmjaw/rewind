import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { Redis } from "ioredis";

const VERDICT_TTL_S = 7 * 24 * 60 * 60;
const CANCEL_TTL_S = 60 * 60;
const LOCK_TTL_MS = 30_000;
const LOCK_RENEW_MS = 10_000;

const keys = {
  verdict: (hash: string) => `rewind:verdict:${hash}`,
  cancel: (sessionId: string, round: number) => `rewind:cancel:${sessionId}:${round}`,
  lock: (sessionId: string) => `rewind:lock:session:${sessionId}`,
  progress: (sessionId: string) => `rewind:progress:${sessionId}`,
};

export interface Lock {
  /** Waits while Redis is away. Rejects once another coordinator has the lock. */
  held(): Promise<void>;
  release(): Promise<void>;
}

/**
 * Everything in Redis can be rebuilt, so losing it never fails a session. All
 * methods except `lock` and `watchProgress` treat an unreachable Redis as empty.
 */
export interface SharedState {
  cachedVerdict(hash: string): Promise<unknown>;
  cacheVerdict(hash: string, verdict: object): Promise<void>;
  /** Tells workers to skip candidates of this round above `index`. */
  cancelAbove(sessionId: string, round: number, index: number): Promise<void>;
  isCancelled(sessionId: string, round: number, index: number): Promise<boolean>;
  /** Waits until the lock is free. */
  lock(sessionId: string): Promise<Lock>;
  publishProgress(sessionId: string, progress: object): Promise<void>;
  /** Returns a function that stops watching. */
  watchProgress(
    sessionId: string,
    onProgress: (progress: unknown) => void,
  ): Promise<() => void>;
  close(): void;
}

export async function connectRedis(url: string): Promise<SharedState> {
  const redis = new Redis(url, {
    lazyConnect: true,
    // Fail fast instead of queueing commands while Redis is away.
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    commandTimeout: 2_000,
    retryStrategy: (attempt) => Math.min(attempt * 200, 2_000),
  });
  redis.on("error", () => {}); // It reconnects by itself.
  await redis.connect();
  let subscriber: Redis | undefined;
  const watchers = new Map<string, Set<(progress: unknown) => void>>();
  const orElse = <T>(fallback: T, reply: Promise<T>) => reply.catch(() => fallback);

  return {
    async cachedVerdict(hash) {
      const text = await orElse(null, redis.get(keys.verdict(hash)));
      return text === null ? undefined : JSON.parse(text);
    },
    async cacheVerdict(hash, verdict) {
      const reply = redis.set(keys.verdict(hash), JSON.stringify(verdict), "EX", VERDICT_TTL_S);
      await orElse(null, reply);
    },
    async cancelAbove(sessionId, round, index) {
      await orElse(null, redis.set(keys.cancel(sessionId, round), index, "EX", CANCEL_TTL_S));
    },
    async isCancelled(sessionId, round, index) {
      const above = await orElse(null, redis.get(keys.cancel(sessionId, round)));
      return above !== null && index > Number(above);
    },
    lock: (sessionId) => takeLock(redis, keys.lock(sessionId)),
    async publishProgress(sessionId, progress) {
      await orElse(0, redis.publish(keys.progress(sessionId), JSON.stringify(progress)));
    },
    async watchProgress(sessionId, onProgress) {
      if (!subscriber) {
        // A connection that subscribes can do nothing else. After a break it
        // reconnects and subscribes again by itself.
        subscriber = redis.duplicate({ enableOfflineQueue: true, commandTimeout: 10_000 });
        subscriber.on("error", () => {});
        subscriber.on("message", (channel, text) => {
          for (const watcher of watchers.get(channel) ?? []) watcher(JSON.parse(text));
        });
      }
      const channel = keys.progress(sessionId);
      const others = watchers.get(channel);
      watchers.set(channel, new Set([...(others ?? []), onProgress]));
      if (!others) await subscriber.subscribe(channel);
      return () => {
        const left = watchers.get(channel);
        left?.delete(onProgress);
        if (left?.size !== 0) return;
        watchers.delete(channel);
        subscriber?.unsubscribe(channel).catch(() => {});
      };
    },
    close() {
      redis.disconnect();
      subscriber?.disconnect();
    },
  };
}

/** Renews the lock if it still holds our token, or takes it if it is gone. */
const RENEW = `
  local holder = redis.call("GET", KEYS[1])
  if holder == false or holder == ARGV[1] then
    redis.call("SET", KEYS[1], ARGV[1], "PX", ARGV[2])
    return 1
  end
  return 0`;

const RELEASE = `
  if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) end
  return 0`;

async function takeLock(redis: Redis, key: string): Promise<Lock> {
  const token = randomUUID();
  /** Undefined means that Redis did not answer. */
  const renew = async (): Promise<boolean | undefined> => {
    const asked = performance.now();
    try {
      const mine = (await redis.eval(RENEW, 1, key, token, LOCK_TTL_MS)) === 1;
      if (mine) heldUntil = asked + LOCK_TTL_MS;
      return mine;
    } catch {
      return undefined;
    }
  };
  let heldUntil = 0;
  let lost = false;

  // After a crash, the previous holder's lock takes up to 30 seconds to expire.
  while (!(await renew())) await sleep(1_000);

  const check = async () => {
    if ((await renew()) === false) lost = true;
  };
  const timer = setInterval(() => void check(), LOCK_RENEW_MS);

  return {
    async held() {
      while (!lost && performance.now() >= heldUntil) {
        await check();
        if (!lost && performance.now() >= heldUntil) await sleep(1_000);
      }
      if (lost) throw new Error("Another coordinator took over this session");
    },
    async release() {
      clearInterval(timer);
      await redis.eval(RELEASE, 1, key, token).catch(() => {});
    },
  };
}
