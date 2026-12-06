export interface CanvasRect {
  left: number;
  top: number;
  width: number;
  height: number;
  right: number;
  bottom: number;
}

export interface WorkerShimHandle {
  updateCanvasRect: (rect: CanvasRect, dpr?: number) => void;
  dispatchInputEvent: (
    target: 'window' | 'document' | 'canvas',
    eventData: any,
  ) => void;
  setVisibility: (hidden: boolean) => void;
  destroy: () => void;
}

type Listener = (event: any) => void;

class ShimEventTarget {
  private _listeners = new Map<string, Set<Listener>>();

  public addEventListener(type: string, listener: any): void {
    if (typeof listener !== 'function') return;
    let set = this._listeners.get(type);
    if (!set) {
      set = new Set();
      this._listeners.set(type, set);
    }
    set.add(listener);
  }

  public removeEventListener(type: string, listener: any): void {
    this._listeners.get(type)?.delete(listener);
  }

  public dispatchEvent(event: any): boolean {
    if (!event || !event.type) return true;
    const set = this._listeners.get(event.type);
    if (!set) return true;
    for (const fn of [...set]) {
      try {
        fn(event);
      } catch (_) {}
    }
    return !event.defaultPrevented;
  }

  public clear(): void {
    this._listeners.clear();
  }
}

function createStyleShim(): Record<string, any> {
  const props = new Map<string, string>();
  return {
    cssText: '',
    setProperty(name: string, value: string) {
      props.set(name, String(value ?? ''));
    },
    getPropertyValue(name: string) {
      return props.get(name) ?? '';
    },
    removeProperty(name: string) {
      const prev = props.get(name) ?? '';
      props.delete(name);
      return prev;
    },
  };
}

function makeBaseEvent(
  type: string,
  init: Record<string, any> = {},
  target?: any,
): any {
  return {
    type,
    target: target ?? null,
    currentTarget: target ?? null,
    bubbles: Boolean(init.bubbles),
    cancelable: Boolean(init.cancelable),
    defaultPrevented: false,
    timeStamp: performance.now(),
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {},
    stopImmediatePropagation() {},
    ...init,
  };
}

/**
 * Installs minimal DOM, Window, Event, and AudioContext shims inside a Web
 * Worker so Emscripten-compiled RetroArch cores can bind to an OffscreenCanvas
 * and stream audio to the main thread's AudioWorklet.
 */
export function installWorkerShims(
  offscreenCanvas: OffscreenCanvas,
  sampleRate: number,
  onAudioFrames: (left: Float32Array, right: Float32Array) => void,
): WorkerShimHandle {
  const g = globalThis as any;
  const windowTarget = new ShimEventTarget();
  const documentTarget = new ShimEventTarget();
  const canvasTarget = new ShimEventTarget();
  const activeTimers = new Set<ReturnType<typeof setInterval>>();

  let rect: CanvasRect = {
    left: 0,
    top: 0,
    width: offscreenCanvas.width || 640,
    height: offscreenCanvas.height || 480,
    right: offscreenCanvas.width || 640,
    bottom: offscreenCanvas.height || 480,
  };
  let devicePixelRatio = 1;
  let isHidden = false;

  // Augment OffscreenCanvas with DOM-like fields expected by Emscripten GL / rwebinput
  const canvasAny = offscreenCanvas as any;
  const canvasAttrs = new Map<string, string>([['id', 'canvas']]);
  canvasAny.id = 'canvas';
  canvasAny.nodeName = 'CANVAS';
  canvasAny.tagName = 'CANVAS';
  canvasAny.style = createStyleShim();
  canvasAny.tabIndex = 0;
  canvasAny.isConnected = true;
  canvasAny.classList = {
    add: () => {},
    remove: () => {},
    toggle: () => false,
    contains: () => false,
  };
  canvasAny.getAttribute = (name: string) => canvasAttrs.get(name) ?? null;
  canvasAny.setAttribute = (name: string, value: string) => {
    canvasAttrs.set(name, String(value));
  };
  canvasAny.removeAttribute = (name: string) => {
    canvasAttrs.delete(name);
  };
  canvasAny.hasAttribute = (name: string) => canvasAttrs.has(name);
  canvasAny.focus = () => {};
  canvasAny.blur = () => {};
  canvasAny.setPointerCapture = () => {};
  canvasAny.releasePointerCapture = () => {};
  canvasAny.hasPointerCapture = () => false;
  canvasAny.requestPointerLock = () => {};
  canvasAny.requestFullscreen = () => Promise.resolve();
  canvasAny.contains = (el: any) => el === offscreenCanvas;
  canvasAny.getBoundingClientRect = () => ({ ...rect });
  canvasAny.addEventListener = (type: string, fn: any) =>
    canvasTarget.addEventListener(type, fn);
  canvasAny.removeEventListener = (type: string, fn: any) =>
    canvasTarget.removeEventListener(type, fn);
  canvasAny.dispatchEvent = (ev: any) => {
    if (ev && !ev.target) ev.target = offscreenCanvas;
    return canvasTarget.dispatchEvent(ev);
  };
  try {
    Object.defineProperties(canvasAny, {
      clientWidth: {
        configurable: true,
        get: () => rect.width || offscreenCanvas.width,
      },
      clientHeight: {
        configurable: true,
        get: () => rect.height || offscreenCanvas.height,
      },
      offsetWidth: {
        configurable: true,
        get: () => rect.width || offscreenCanvas.width,
      },
      offsetHeight: {
        configurable: true,
        get: () => rect.height || offscreenCanvas.height,
      },
    });
  } catch (_) {}

  // Event constructors (used by LibretroAdapter synthetic fallback & Emscripten)
  for (const ctor of [
    'KeyboardEvent',
    'MouseEvent',
    'WheelEvent',
    'PointerEvent',
    'FocusEvent',
    'TouchEvent',
    'InputEvent',
  ]) {
    if (typeof g[ctor] === 'undefined') {
      g[ctor] = function ShimEvent(type: string, init: any = {}) {
        return makeBaseEvent(type, init);
      };
    }
  }

  const resizeObservers = new Set<(entries: any[]) => void>();
  if (typeof g.ResizeObserver === 'undefined') {
    g.ResizeObserver = class ShimResizeObserver {
      constructor(private readonly _cb: (entries: any[]) => void) {}
      public observe(): void {
        resizeObservers.add(this._cb);
      }
      public unobserve(): void {
        resizeObservers.delete(this._cb);
      }
      public disconnect(): void {
        resizeObservers.delete(this._cb);
      }
    };
  }
  if (typeof g.MutationObserver === 'undefined') {
    g.MutationObserver = class ShimMutationObserver {
      public observe(): void {}
      public disconnect(): void {}
      public takeRecords(): any[] {
        return [];
      }
    };
  }
  if (typeof g.IntersectionObserver === 'undefined') {
    g.IntersectionObserver = class ShimIntersectionObserver {
      public observe(): void {}
      public unobserve(): void {}
      public disconnect(): void {}
      public takeRecords(): any[] {
        return [];
      }
    };
  }

  const origAddEventListener =
    typeof g.addEventListener === 'function'
      ? g.addEventListener.bind(g)
      : null;
  const origRemoveEventListener =
    typeof g.removeEventListener === 'function'
      ? g.removeEventListener.bind(g)
      : null;

  g.window = g;
  g.addEventListener = (type: string, fn: any, opts?: any) => {
    if (
      origAddEventListener &&
      (type === 'message' || type === 'error' || type === 'messageerror')
    ) {
      origAddEventListener(type, fn, opts);
      return;
    }
    windowTarget.addEventListener(type, fn);
  };
  g.removeEventListener = (type: string, fn: any, opts?: any) => {
    if (
      origRemoveEventListener &&
      (type === 'message' || type === 'error' || type === 'messageerror')
    ) {
      origRemoveEventListener(type, fn, opts);
      return;
    }
    windowTarget.removeEventListener(type, fn);
  };
  g.dispatchEvent = (ev: any) => windowTarget.dispatchEvent(ev);
  try {
    Object.defineProperties(g, {
      innerWidth: {
        configurable: true,
        get: () => rect.width || offscreenCanvas.width,
      },
      innerHeight: {
        configurable: true,
        get: () => rect.height || offscreenCanvas.height,
      },
      devicePixelRatio: { configurable: true, get: () => devicePixelRatio },
    });
  } catch (_) {}

  g.getComputedStyle =
    g.getComputedStyle ||
    (() => {
      const w = `${rect.width || offscreenCanvas.width || 640}px`;
      const h = `${rect.height || offscreenCanvas.height || 480}px`;
      return {
        ...createStyleShim(),
        width: w,
        height: h,
        getPropertyValue(name: string) {
          if (name === 'width') return w;
          if (name === 'height') return h;
          return '';
        },
      };
    });
  g.matchMedia =
    g.matchMedia ||
    (() => ({
      matches: false,
      media: '',
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));

  g.screen = g.screen || {
    width: 1920,
    height: 1080,
    availWidth: 1920,
    availHeight: 1080,
  };

  g.document = {
    get hidden() {
      return isHidden;
    },
    get visibilityState() {
      return isHidden ? 'hidden' : 'visible';
    },
    activeElement: offscreenCanvas,
    body: {
      appendChild: () => {},
      removeChild: () => {},
      style: createStyleShim(),
    },
    head: {
      appendChild: () => {},
      removeChild: () => {},
      style: createStyleShim(),
    },
    documentElement: {
      style: createStyleShim(),
    },
    getElementById: (id: string) => (id === 'canvas' ? offscreenCanvas : null),
    querySelector: (selector: string) =>
      selector === '#canvas' || selector === 'canvas' ? offscreenCanvas : null,
    querySelectorAll: (selector: string) =>
      selector === '#canvas' || selector === 'canvas' ? [offscreenCanvas] : [],
    contains: () => true,
    createElement: (tag: string) => {
      if (tag === 'canvas') {
        return typeof OffscreenCanvas !== 'undefined'
          ? new OffscreenCanvas(300, 150)
          : { style: {}, getContext: () => null };
      }
      return {
        style: createStyleShim(),
        setAttribute: () => {},
        getAttribute: () => null,
        addEventListener: () => {},
      };
    },
    addEventListener: (type: string, fn: any) =>
      documentTarget.addEventListener(type, fn),
    removeEventListener: (type: string, fn: any) =>
      documentTarget.removeEventListener(type, fn),
    dispatchEvent: (ev: any) => {
      if (ev && !ev.target) ev.target = g.document;
      return documentTarget.dispatchEvent(ev);
    },
    pointerLockElement: null,
    fullscreenElement: null,
    exitPointerLock: () => {},
    exitFullscreen: () => Promise.resolve(),
  };

  // Web Audio shim forwarding PCM buffers to the main-thread AudioWorklet
  class ShimAudioNode {
    public connect(): any {
      return this;
    }
    public disconnect(): void {}
  }

  class ShimGainNode extends ShimAudioNode {
    public gain = { value: 1, setValueAtTime: () => {} };
  }

  class ShimAudioContext {
    public readonly sampleRate: number = sampleRate || 48000;
    public state: 'running' | 'suspended' | 'closed' = 'running';
    public readonly destination = new ShimAudioNode();
    public readonly baseLatency = 0.01;
    public readonly outputLatency = 0.01;
    public onstatechange: ((ev: any) => void) | null = null;
    private readonly _startMs = performance.now();
    private readonly _events = new ShimEventTarget();

    public addEventListener(type: string, fn: any): void {
      this._events.addEventListener(type, fn);
    }

    public removeEventListener(type: string, fn: any): void {
      this._events.removeEventListener(type, fn);
    }

    public dispatchEvent(ev: any): boolean {
      return this._events.dispatchEvent(ev);
    }

    public get currentTime(): number {
      return (performance.now() - this._startMs) / 1000;
    }

    public resume(): Promise<void> {
      this.state = 'running';
      const ev = makeBaseEvent('statechange', {}, this);
      this.onstatechange?.(ev);
      this._events.dispatchEvent(ev);
      return Promise.resolve();
    }

    public suspend(): Promise<void> {
      this.state = 'suspended';
      const ev = makeBaseEvent('statechange', {}, this);
      this.onstatechange?.(ev);
      this._events.dispatchEvent(ev);
      return Promise.resolve();
    }

    public close(): Promise<void> {
      this.state = 'closed';
      this._events.clear();
      return Promise.resolve();
    }

    public createGain(): ShimGainNode {
      return new ShimGainNode();
    }

    public createBuffer(channels: number, length: number, sr: number): any {
      const rate = sr || this.sampleRate || 48000;
      const bufs = Array.from(
        { length: channels },
        () => new Float32Array(length),
      );
      return {
        numberOfChannels: channels,
        length,
        sampleRate: rate,
        duration: length / rate,
        getChannelData: (ch: number) => bufs[ch] || bufs[0],
      };
    }

    public createBufferSource(): any {
      const src: any = Object.assign(new ShimAudioNode(), {
        buffer: null as any,
        loop: false,
        onended: null as (() => void) | null,
        start: () => {
          const buf = src.buffer;
          if (buf && typeof buf.getChannelData === 'function') {
            const left = new Float32Array(buf.getChannelData(0));
            const right =
              buf.numberOfChannels > 1
                ? new Float32Array(buf.getChannelData(1))
                : new Float32Array(left);
            onAudioFrames(left, right);
          }
          if (typeof src.onended === 'function') {
            const delayMs = buf?.duration
              ? Math.max(1, buf.duration * 1000)
              : 16;
            setTimeout(() => {
              try {
                src.onended?.();
              } catch (_) {}
            }, delayMs);
          }
        },
        stop: () => {},
      });
      return src;
    }

    public createScriptProcessor(
      bufferSize = 1024,
      _inputChannels = 0,
      outputChannels = 2,
    ): any {
      const size = bufferSize || 1024;
      const channels = Math.max(1, outputChannels || 2);
      const leftBuf = new Float32Array(size);
      const rightBuf = new Float32Array(size);
      const outputBuffer = {
        numberOfChannels: channels,
        length: size,
        sampleRate: this.sampleRate,
        getChannelData: (ch: number) => (ch === 0 ? leftBuf : rightBuf),
      };
      const node: any = Object.assign(new ShimAudioNode(), {
        bufferSize: size,
        onaudioprocess: null as ((ev: any) => void) | null,
      });

      const intervalMs = Math.max(4, (size / this.sampleRate) * 1000);
      const timer = setInterval(() => {
        if (
          this.state !== 'running' ||
          typeof node.onaudioprocess !== 'function'
        ) {
          return;
        }
        leftBuf.fill(0);
        rightBuf.fill(0);
        try {
          node.onaudioprocess({ outputBuffer });
          onAudioFrames(
            new Float32Array(leftBuf),
            new Float32Array(channels > 1 ? rightBuf : leftBuf),
          );
        } catch (_) {}
      }, intervalMs);
      activeTimers.add(timer);

      node.disconnect = () => {
        clearInterval(timer);
        activeTimers.delete(timer);
      };
      return node;
    }
  }

  g.AudioContext = ShimAudioContext;
  g.webkitAudioContext = ShimAudioContext;

  return {
    updateCanvasRect(nextRect: CanvasRect, dpr = 1) {
      rect = nextRect;
      devicePixelRatio = dpr;
      windowTarget.dispatchEvent(makeBaseEvent('resize', {}, g));
      for (const cb of [...resizeObservers]) {
        try {
          cb([
            {
              target: offscreenCanvas,
              contentRect: {
                x: nextRect.left,
                y: nextRect.top,
                left: nextRect.left,
                top: nextRect.top,
                width: nextRect.width,
                height: nextRect.height,
                right: nextRect.right,
                bottom: nextRect.bottom,
              },
            },
          ]);
        } catch (_) {}
      }
    },
    dispatchInputEvent(target, eventData) {
      const targetObj =
        target === 'canvas'
          ? offscreenCanvas
          : target === 'document'
            ? g.document
            : g;
      const ev = makeBaseEvent(eventData.type, eventData, targetObj);
      if (target === 'canvas') canvasTarget.dispatchEvent(ev);
      else if (target === 'document') documentTarget.dispatchEvent(ev);
      else windowTarget.dispatchEvent(ev);
    },
    setVisibility(hidden: boolean) {
      isHidden = hidden;
      documentTarget.dispatchEvent(
        makeBaseEvent('visibilitychange', {}, g.document),
      );
    },
    destroy() {
      for (const timer of activeTimers) clearInterval(timer);
      activeTimers.clear();
      resizeObservers.clear();
      windowTarget.clear();
      documentTarget.clear();
      canvasTarget.clear();
    },
  };
}
