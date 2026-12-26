import { describe, expect, it } from 'vite-plus/test';
import { warmBlocks, warmUp } from '../../../src/sound/compile/warm-up.ts';

function blocks(cost: (index: number) => number) {
  let count = 0;
  let time = 0;
  warmBlocks(
    () => {
      time += cost(count++);
    },
    128 / 48,
    () => time,
  );
  return count;
}

describe('warming a patch before playback', () => {
  it('skips the optimization if a dry run traps', async () => {
    const { default: binaryen } = await import('binaryen');
    const processor = binaryen.parseText('(module (func (export "process") (unreachable)))');
    try {
      const module = await WebAssembly.compile(processor.emitBinary() as BufferSource);
      expect(warmUp(module, 128 / 48)).toBeUndefined();
    } finally {
      processor.dispose();
    }
  });

  it('needs several fast blocks and does not count the first compilation as a speedup', () => {
    const costs = [20, 4, 4, 0.2, 4, 0.2, 0.2, 0.2];
    expect(blocks(i => costs[i]!)).toBe(costs.length);
  });

  it('waits for a slow processor to speed up, even on a slower machine', () => {
    expect(blocks(i => (i < 2 ? 12 : 1))).toBe(5);
    expect(blocks(i => (i < 30 ? 6 : 1.5))).toBe(33);
  });

  it('does not mistake a slow second call for a speedup while blocks still miss the deadline', () => {
    const costs = [20, 35, 6, 6, 6, 0.4, 0.4, 0.4];
    expect(blocks(i => costs[i]!)).toBe(costs.length);
  });

  it('finishes quickly for a light patch', () => {
    expect(blocks(() => 0.2)).toBe(3);
  });

  it('stops on sustained headroom when the processor starts out optimized', () => {
    expect(blocks(() => 1)).toBe(12);
    expect(blocks(i => (i === 10 ? 2 : 1))).toBe(23);
  });

  it('bounds the wait and the work even without a speedup', () => {
    expect(blocks(() => 500)).toBe(3);
    expect(blocks(() => 2)).toBe(96);
  });
});
