// Run the first blocks on the compiler's thread. V8 compiles a large Wasm function
// on its first call and optimizes it in the background while it runs.
export function warmUp(module: WebAssembly.Module, blockMs: number) {
  // The worklet uses a fresh instance. A dry run with empty inputs and parameters
  // can trap even when the live patch works, so it must not reject the compile.
  try {
    const { process } = new WebAssembly.Instance(module).exports;
    if (typeof process !== 'function') return;
    warmBlocks(() => process(), blockMs);
    return module;
  } catch {
    return;
  }
}

export function warmBlocks(process: () => void, blockMs: number, now = () => performance.now()) {
  const start = now();
  let before = start;
  let cold = 0;
  let fast = 0;
  let fitting = 0;
  // Limit both the delay on a slow machine and the work with a coarse clock.
  for (let i = 0; i < 96; i++) {
    process();
    const end = now();
    const cost = end - before;
    if (end - start >= 1500) return;
    before = end;
    // Leave room for the other processor during the fade. Even on a machine
    // where that is out of reach, stop after a sustained speedup.
    if (i === 1) cold = cost; // The first call can include compilation.
    // A scheduling pause can inflate the baseline. A block that misses its deadline is never fast.
    fast = cost < blockMs / 4 || (cost < blockMs && cost < cold / 2) ? fast + 1 : 0;
    // Already optimized code can start at its steady cost. If two copies fit for
    // a full 32 ms of audio, do not keep waiting for a speedup that may never come.
    fitting = cost < blockMs / 2 ? fitting + 1 : 0;
    if (fast === 3 || fitting * blockMs >= 32) return;
  }
}
