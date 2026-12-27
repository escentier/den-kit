// The sound of a version that could not start: the session says so where a patch that does not
// compile says it, until that version's sound starts, also when the same compiled sound is loaded
// again without a compile (audio started again, or a host's audio ran again).
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { KitSession } from '../../../src/editor/session.ts';
import { catalog } from '../../../src/sound/blocks/index.ts';
import type { AudioEngine } from '../../../src/sound/audio-engine.ts';
import type { WorkerLike } from '../../../src/sound/compile/compile-client.ts';
import type { Artifact } from '../../../src/sound/compile/protocol.ts';
import { starter } from '../../../src/work/starters.ts';

/** Every compile succeeds at once. */
function compiler(): WorkerLike {
  const worker: WorkerLike = {
    onmessage: null,
    onerror: null,
    postMessage(request) {
      const result = {
        hash: request.hash,
        meta: {},
        moduleSource: '',
        wasm: new ArrayBuffer(0),
        processorName: '',
        sampleRate: 48000,
        compileMs: 1200,
      } as unknown as Artifact;
      queueMicrotask(() => worker.onmessage?.({ data: { id: request.id, result } }));
    },
    terminate() {},
  };
  return worker;
}

/** An engine that runs, and cannot make the first `failures` sounds it is given. */
function engine(failures: number) {
  const fake = {
    running: true,
    currentHash: null as string | null,
    heldNotes: [] as number[],
    probeAnalysers: [],
    outAnalyser: null,
    start: async () => true,
    async load(artifact: Artifact) {
      if (failures-- > 0) throw new Error('No room for another processor.');
      fake.currentHash = artifact.hash;
    },
    setParam() {},
    setAssets() {},
    setTestSignal() {},
    unload() {},
  };
  return fake;
}

describe('a sound that could not start', () => {
  it('shows as an error until that version starts, also when its compiled sound is loaded again', async () => {
    const sound = engine(1);
    const session = new KitSession({
      storage: null,
      createWorker: () => compiler() as unknown as Worker,
      engine: sound as unknown as AudioEngine,
    });
    session.replace(starter('bass', catalog), 'Bass', false);
    await session.compileNow();
    expect(session.compile.value).toEqual({
      is: 'error',
      message: expect.stringMatching(/could not start.*No room for another processor/),
    });
    // Audio starts again: the compiled sound is loaded as it is, and it starts this time.
    expect(await session.enableAudio()).toBe(true);
    expect(sound.currentHash).toBe(session.generated.value.hash);
    expect(session.compile.value).toEqual({ is: 'ok' });
  });
});

describe('the latest sound of a live edit', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function playing() {
    vi.useFakeTimers();
    const sound = engine(0);
    const load = vi.spyOn(sound, 'load');
    const worker = compiler();
    const session = new KitSession({
      storage: null,
      createWorker: () => worker as unknown as Worker,
      engine: sound as unknown as AudioEngine,
    });
    session.replace(starter('bass', catalog), 'Bass', false);
    const change = () => {
      const hash = session.generated.value.hash;
      session.commit([{ op: 'setConfig', node: 'osc1', key: 'waveform', value: 'sine' }]);
      expect(session.generated.value.hash).not.toBe(hash);
    };
    return { session, load, worker, change };
  }

  it('compiling now consumes the pending timer', async () => {
    const { session, load } = playing();
    await session.compileNow();
    await vi.advanceTimersByTimeAsync(250);
    expect(load).toHaveBeenCalledOnce();
  });

  it('only the latest caller loads a compile shared across an undo', async () => {
    const { session, load, change } = playing();
    const first = session.compileNow();
    change();
    session.undo();
    const latest = session.compileNow();
    const [a, b] = await Promise.all([first, latest]);
    expect(a).toBeTruthy();
    expect(b).toBe(a);
    expect(load).toHaveBeenCalledOnce();
    expect(session.compile.value).toEqual({ is: 'ok' });
  });

  it('keeps the pending undo when the first compile fails with the same hash', async () => {
    const { session, load, worker, change } = playing();
    vi.spyOn(worker, 'postMessage').mockImplementationOnce(({ id }) => {
      queueMicrotask(() =>
        worker.onmessage?.({ data: { id, error: { message: 'old failure', issues: [] } } }),
      );
    });
    const first = session.compileNow();
    change();
    session.undo();
    await first;
    expect(session.compile.value).toEqual({ is: 'waiting' });
    await vi.advanceTimersByTimeAsync(250);
    expect(session.compile.value).toEqual({ is: 'ok' });
    expect(load).toHaveBeenCalledOnce();
  });

  it('a late load failure cannot overwrite a newer load of the same sound', async () => {
    const { session, load } = playing();
    let fail!: (reason: Error) => void;
    load.mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          fail = reject;
        }),
    );
    const first = session.compileNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(load).toHaveBeenCalledOnce();
    await session.enableAudio();
    expect(load).toHaveBeenCalledTimes(2);
    fail(new Error('old load failed'));
    await first;
    expect(session.compile.value).toEqual({ is: 'ok' });
    expect(session.toasts.value.map(t => t.text).join(' ')).not.toContain('old load failed');
  });
});
