// The page side of a canvas: hands the canvas to a worker, feeds it a
// frame of data (time, the sound, control values and ranges, the look's
// colours, the mouse) each animation frame, one at a time, and stops it if a
// load, draw or mouse handler takes too long. Mouse events go in order with the current
// controls; consecutive moves waiting for the worker share one event. Control writes come back
// through `set`, numbered, and the page says which writes it has taken in
// (`acked` in the controls it sends).
import type { InjectionKey } from 'vue';
import CanvasWorker from './canvas.worker.ts?worker';
import { canvasError } from './diagnostics.ts';
import type {
  CanvasControls,
  CanvasFrame,
  CanvasPointer,
  CanvasPointerEvent,
} from './canvas-api.ts';

export type { CanvasFrame };
export interface CanvasStatus {
  error: string | null;
  line?: number;
}
export interface CanvasEvents {
  status(status: CanvasStatus): void;
  /** The code loaded; `interactive`: it handles the mouse (exports pointer). */
  loaded?(interactive: boolean): void;
  /** The canvas moved a control (its `write`-th write). */
  set?(id: string, values: Record<string, number | boolean>, write: number): void;
  cursor?(cursor: string): void;
  /** The worker finished handling mouse event `seq` (and sent what it wrote). */
  handled?(seq: number): void;
  /** A frame finished drawing. */
  drawn?(): void;
}

/** Time allowed to start the worker and load the code, including a reload. */
export const CANVAS_LOAD_TIMEOUT_MS = 10_000;
/** Time allowed for one draw or mouse handler. */
export const CANVAS_TIMEOUT_MS = 1500;
// A resumed page can run animation frames before it delivers queued worker messages.
const REPLY_GRACE_MS = 100;

type Task =
  | { is: 'loading'; loadId: number; pointer: number | null }
  | { is: 'drawing'; pointer: number | null }
  | { is: 'handling'; pointer: number };
type Busy = Task & { worker: Worker; deadline: number | 'checking' };
type State = { is: 'idle'; worker: Worker } | Busy;

function waiting(worker: Worker, task: Task): Busy {
  const limit = task.is === 'loading' ? CANVAS_LOAD_TIMEOUT_MS : CANVAS_TIMEOUT_MS;
  return { worker, ...task, deadline: performance.now() + limit };
}

function afterLoadOrDraw({ worker, pointer }: Busy): State {
  return pointer === null ? { worker, is: 'idle' } : waiting(worker, { is: 'handling', pointer });
}

interface QueuedPointer {
  seq: number;
  event: CanvasPointerEvent;
  pointer: CanvasPointer;
  controls: () => CanvasControls;
}

export class CanvasRunner {
  private state: State | null;
  private seq = 0;
  private readonly pointers: QueuedPointer[] = [];
  private lastPointerBeforeFrame = 0;
  private readonly snapshots = new Map<number, (blob: Blob | null) => void>();
  private readonly on: CanvasEvents;

  constructor(
    canvas: HTMLCanvasElement,
    code: string,
    props: Record<string, unknown>,
    size: { w: number; h: number; ratio: number },
    on: CanvasEvents,
  ) {
    this.on = on;
    const offscreen = canvas.transferControlToOffscreen();
    const worker = new CanvasWorker();
    this.state = waiting(worker, { is: 'loading', loadId: 0, pointer: null });
    worker.onmessage = (e: MessageEvent) => {
      const state = this.state;
      if (!state) return; // stopped: what it still had on the way is not this canvas's any more
      const m = e.data;
      if (m.type === 'loaded' && state.is === 'loading' && m.loadId === state.loadId) {
        this.state = afterLoadOrDraw(state);
        this.on.status({ error: null });
        this.on.loaded?.(!!m.interactive);
      } else if (m.type === 'drawn' && state.is === 'drawing') {
        if (m.elapsedMs > CANVAS_TIMEOUT_MS) return this.timeout();
        this.state = afterLoadOrDraw(state);
        // Service input already waiting at the end of this draw before starting another.
        // Later input can keep arriving without starving the next frame.
        this.lastPointerBeforeFrame = this.pointers.at(-1)?.seq ?? 0;
        this.on.drawn?.();
      } else if (m.type === 'error') {
        if (m.loadId !== undefined) {
          if (state.is !== 'loading' || m.loadId !== state.loadId) return;
          this.state = afterLoadOrDraw(state);
        }
        this.on.status(canvasError(m.message, m.line));
      } else if (m.type === 'set') this.on.set?.(String(m.id), m.values, Number(m.write));
      else if (m.type === 'cursor') this.on.cursor?.(String(m.cursor));
      else if (
        m.type === 'handled' &&
        state.is !== 'idle' &&
        state.pointer !== null &&
        m.seq === state.pointer
      ) {
        if (m.elapsedMs > CANVAS_TIMEOUT_MS) return this.timeout();
        if (state.is === 'loading') state.pointer = null;
        else if (state.is === 'drawing')
          this.state = waiting(worker, { is: 'drawing', pointer: null });
        else this.state = { worker, is: 'idle' };
        this.on.handled?.(m.seq);
        this.sendNextPointer();
      } else if (m.type === 'snapshot') {
        const done = this.snapshots.get(Number(m.seq));
        this.snapshots.delete(Number(m.seq));
        done?.(m.blob instanceof Blob ? m.blob : null);
      }
    };
    worker.onerror = e => {
      e.preventDefault();
      if (this.state) this.on.status(canvasError(e.message || 'The canvas crashed.'));
    };
    worker.postMessage({ type: 'init', canvas: offscreen, code, props, ...size, loadId: 0 }, [
      offscreen,
    ]);
  }

  setCode(code: string, props: Record<string, unknown>) {
    if (!this.state) return;
    const { worker } = this.state;
    const loadId = ++this.seq;
    this.pointers.length = 0;
    this.state = waiting(worker, { is: 'loading', loadId, pointer: null });
    worker.postMessage({ type: 'code', code, props, loadId });
  }
  setProps(props: Record<string, unknown>) {
    this.state?.worker.postMessage({ type: 'props', props });
  }
  resize(size: { w: number; h: number; ratio: number }) {
    this.state?.worker.postMessage({ type: 'resize', ...size });
  }

  /** Queue a mouse event; a delivered event is acknowledged by its sequence number. */
  pointer(event: CanvasPointerEvent, state: CanvasPointer, controls: () => CanvasControls): number {
    if (!this.state) return -1;
    const seq = ++this.seq;
    const last = this.pointers.at(-1);
    if (event.type === 'move' && last?.event.type === 'move') {
      // Keep the full travel for controls that use relative movement.
      event = { ...event, dx: last.event.dx + event.dx, dy: last.event.dy + event.dy };
      this.pointers.pop();
    }
    this.pointers.push({ event, pointer: state, controls, seq });
    this.sendNextPointer();
    return seq;
  }

  private sendNextPointer() {
    const state = this.state;
    if (!state || (state.is !== 'idle' && state.pointer !== null)) return;
    const next = this.pointers.shift();
    if (!next) return;
    if (state.is === 'idle')
      this.state = waiting(state.worker, { is: 'handling', pointer: next.seq });
    else state.pointer = next.seq;
    state.worker.postMessage({
      type: 'pointer',
      seq: next.seq,
      event: next.event,
      pointer: next.pointer,
      controls: next.controls(),
    });
  }

  /** A PNG of what the canvas shows now (null when it is stopped or does not answer in time). */
  snapshot(timeoutMs = 1000): Promise<Blob | null> {
    if (!this.state) return Promise.resolve(null);
    const { worker } = this.state;
    const seq = ++this.seq;
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.snapshots.delete(seq);
        resolve(null);
      }, timeoutMs);
      this.snapshots.set(seq, blob => {
        clearTimeout(timer);
        resolve(blob);
      });
      worker.postMessage({ type: 'snapshot', seq });
    });
  }

  private timeout() {
    const loading = this.state?.is === 'loading';
    this.stop();
    this.on.status({
      error: loading
        ? `Stopped: the code took longer than ${CANVAS_LOAD_TIMEOUT_MS / 1000} s to load.`
        : `Stopped: one frame took longer than ${CANVAS_TIMEOUT_MS / 1000} s (an endless loop?). Fix the code and apply it again.`,
    });
  }

  /** Check the worker's deadline and send a frame when it is the frame's turn. */
  frame(data: () => CanvasFrame): boolean {
    const state = this.state;
    if (!state) return false;
    if (state.is !== 'idle') {
      if (state.deadline === 'checking') return false;
      if (performance.now() > state.deadline) {
        // A reply reports the worker's own elapsed time. Only a missing reply needs this check.
        state.deadline = 'checking';
        setTimeout(() => {
          if (this.state === state) this.timeout();
        }, REPLY_GRACE_MS);
        return false;
      }
      if (state.is !== 'handling') return false;
    }
    const nextPointer = this.pointers[0];
    if (nextPointer && nextPointer.seq <= this.lastPointerBeforeFrame) return false;
    const f = data();
    this.state =
      state.is === 'handling'
        ? { ...state, is: 'drawing' }
        : waiting(state.worker, { is: 'drawing', pointer: null });
    state.worker.postMessage({ type: 'frame', ...f }, [f.wave.buffer, f.spectrum.buffer]);
    return true;
  }

  get stopped() {
    return !this.state;
  }
  stop() {
    this.state?.worker.terminate();
    this.state = null;
    this.pointers.length = 0;
    for (const done of this.snapshots.values()) done(null);
    this.snapshots.clear();
  }
}

/** Whether a failed canvas shows its diagnostic and last frame. */
export const SHOW_CANVAS_ERRORS: InjectionKey<boolean> = Symbol('den-kit-show-canvas-errors');

/** Each canvas's canvas → its runner, so a picture of the plugin can ask the canvas for what it shows. */
export const CANVAS_RUNNERS = new WeakMap<HTMLCanvasElement, CanvasRunner>();
export function canvasSnapshot(canvas: HTMLCanvasElement): Promise<Blob | null> | null {
  const runner = CANVAS_RUNNERS.get(canvas);
  return runner ? runner.snapshot() : null;
}
