import type { Database } from 'bun:sqlite';
import { NfLiveError } from '../nf-live-client';
import { sha256Hex } from '../seal';

export const EXPLICIT_IDEMPOTENCY_TTL_MS = 5 * 60 * 1000;
export const IMPLICIT_FINGERPRINT_TTL_MS = 15 * 1000;

function canonicalize(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalize(obj[k])}`).join(',')}}`;
}

export class IdempotencyStore {
  constructor(
    private readonly db: Database,
    private readonly clock: () => number = Date.now,
  ) {}

  prune(now = this.clock()): void {
    this.db.query('DELETE FROM mcp_idempotency WHERE expiresAt <= ?').run(now);
  }

  deriveKey(params: {
    tool: string;
    instanceId: string;
    explicitKey?: string;
    payload: unknown;
  }): { dedupKey: string; ttlMs: number; explicit: boolean } {
    if (params.explicitKey?.trim()) {
      const clean = params.explicitKey.trim().slice(0, 128);
      return {
        dedupKey: sha256Hex(`explicit:${params.tool}:${params.instanceId}:${clean}`),
        ttlMs: EXPLICIT_IDEMPOTENCY_TTL_MS,
        explicit: true,
      };
    }
    return {
      dedupKey: sha256Hex(`implicit:${params.tool}:${params.instanceId}:${canonicalize(params.payload)}`),
      ttlMs: IMPLICIT_FINGERPRINT_TTL_MS,
      explicit: false,
    };
  }

  async run<T extends Record<string, unknown>>(
    params: { tool: string; instanceId: string; explicitKey?: string; payload: unknown },
    fn: () => Promise<T>,
  ): Promise<{ value: T; deduplicated: boolean }> {
    const now = this.clock();
    this.prune(now);
    const { dedupKey, ttlMs } = this.deriveKey(params);

    const existing = this.db.transaction(() => {
      const row = this.db.query<{ state: string; responseJson: string | null; expiresAt: number }, [string]>(
        'SELECT state, responseJson, expiresAt FROM mcp_idempotency WHERE dedupKey=?',
      ).get(dedupKey);
      if (row && row.expiresAt > now) {
        return row;
      }
      this.db.query(
        'INSERT OR REPLACE INTO mcp_idempotency(dedupKey, tool, instanceId, state, responseJson, createdAt, expiresAt) VALUES(?, ?, ?, ?, NULL, ?, ?)',
      ).run(dedupKey, params.tool, params.instanceId, 'in_flight', now, now + ttlMs);
      return null;
    }).immediate();

    if (existing) {
      if (existing.state === 'in_flight') {
        throw new NfLiveError(
          'DUPLICATE_IN_FLIGHT',
          409,
          '相同的写操作正在执行中，请勿并发重试；稍后可先查询会话状态确认是否已送达',
        );
      }
      if (existing.responseJson) {
        return {
          value: JSON.parse(existing.responseJson) as T,
          deduplicated: true,
        };
      }
    }

    try {
      const value = await fn();
      const finishedAt = this.clock();
      this.db.query(
        'UPDATE mcp_idempotency SET state=?, responseJson=?, expiresAt=? WHERE dedupKey=?',
      ).run('completed', JSON.stringify(value), finishedAt + ttlMs, dedupKey);
      return { value, deduplicated: false };
    } catch (err) {
      // Release slot on failure so callers may retry intentionally after checking upstream state.
      this.db.query('DELETE FROM mcp_idempotency WHERE dedupKey=?').run(dedupKey);
      throw err;
    }
  }
}
