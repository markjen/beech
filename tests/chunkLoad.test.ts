import { describe, expect, it, vi } from 'vitest';
import { CHUNK_RETRY_DELAYS_MS, loadChunk } from '../src/net/chunkLoad';

describe('loadChunk', () => {
  it('returns the first load without waiting when it succeeds', async () => {
    const load = vi.fn(async () => 'shop');
    await expect(loadChunk(load, [0, 0])).resolves.toBe('shop');
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('retries failed loads and returns the first success', async () => {
    const load = vi.fn(async () => {
      if (load.mock.calls.length < 3) throw new Error('Failed to fetch dynamically imported module');
      return 'shop';
    });
    await expect(loadChunk(load, [0, 0])).resolves.toBe('shop');
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('throws the last error after the retries are spent', async () => {
    const load = vi.fn(async () => {
      throw new Error('Failed to fetch dynamically imported module');
    });
    await expect(loadChunk(load, [0, 0])).rejects.toThrow('Failed to fetch dynamically imported module');
    // one first attempt + one retry per delay
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('waits between attempts (a failed preload does not spin)', async () => {
    const load = vi.fn(async () => {
      throw new Error('chunk down');
    });
    const started = Date.now();
    await expect(loadChunk(load, [25, 25])).rejects.toThrow('chunk down');
    expect(Date.now() - started).toBeGreaterThanOrEqual(45);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('retries twice by default', () => {
    expect(CHUNK_RETRY_DELAYS_MS).toEqual([1000, 3000]);
  });
});
