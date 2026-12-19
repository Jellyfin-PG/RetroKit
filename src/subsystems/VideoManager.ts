import type { ICoreAdapter } from '../adapters/ICoreAdapter';
import { CoreRegistry } from '../core/CoreRegistry';

export type DisplayScale = 'fit' | 'stretch' | 'integer' | number;

export interface DisplayScaleOption {
  value: string;
  label: string;
}

const FLEXIBLE_DISPLAY_SCALES: readonly DisplayScaleOption[] = [
  { value: 'fit', label: 'Fit Screen (Aspect Ratio)' },
  { value: 'stretch', label: 'Stretch to Fill' },
];

export interface IVideoManager {
  readonly aspectRatio: string;
  readonly displayScale: DisplayScale;
  getDisplayScaleOptions(): DisplayScaleOption[];
  /** CSS display sizing only; returns false for unsupported or invalid input. */
  setDisplayScale(scale: string | number): boolean;
  readonly rotation: number;
  readonly currentShader: string;
  setShader(
    shader:
      | 'crt-geom'
      | 'scanlines'
      | 'xbrz'
      | 'sharp-bilinear'
      | 'disabled'
      | string,
  ): Promise<void>;
  setAspectRatio(
    mode: 'auto' | '4:3' | '16:9' | 'stretch' | 'pixel-perfect',
  ): void;
  setRotation(degrees: 0 | 90 | 180 | 270): void;
  setVsync(enabled: boolean): void;
  takeScreenshot(
    format?: 'image/png' | 'image/jpeg' | 'image/webp',
    quality?: number,
  ): Promise<Blob>;
  getMetrics(): { internalWidth: number; internalHeight: number; fps: number };
  clear(): void;
  destroy(): void;
}

export class VideoManager implements IVideoManager {
  private _aspectRatio: 'auto' | '4:3' | '16:9' | 'stretch' | 'pixel-perfect' =
    'auto';
  private _fixedDisplayScale: number | null = null;
  private _displayReference: {
    canvas: HTMLCanvasElement;
    coreId: string | undefined;
    width: number;
    height: number;
  } | null = null;
  private _rotation: 0 | 90 | 180 | 270 = 0;
  private _currentShader = 'disabled';
  private _resizeObserver: any = null;
  private _observedParent: HTMLElement | null = null;
  private _shaderOverlay: HTMLDivElement | null = null;
  private _onWindowResizeRef: (() => void) | null = null;

  constructor(
    private readonly _getAdapter: () => ICoreAdapter | null,
    private readonly _getCanvas: () => HTMLCanvasElement | null,
  ) {
    if (typeof window !== 'undefined') {
      this._onWindowResizeRef = () => this.updateLayout();
      window.addEventListener('resize', this._onWindowResizeRef);
    }
  }

  public get aspectRatio(): string {
    return this._aspectRatio;
  }

  public get displayScale(): DisplayScale {
    if (this._fixedDisplayScale !== null) return this._fixedDisplayScale;
    if (this._aspectRatio === 'stretch') return 'stretch';
    if (this._aspectRatio === 'pixel-perfect') return 'integer';
    return 'fit';
  }

  public getDisplayScaleOptions(): DisplayScaleOption[] {
    const options = FLEXIBLE_DISPLAY_SCALES.map((option) => ({ ...option }));
    if (this._getDisplayTarget()?.tagName.toLowerCase() === 'ruffle-player') {
      return options;
    }
    return [
      ...options,
      { value: 'integer', label: 'Auto Integer Scale' },
      ...[1, 2, 3, 4].map((factor) => ({
        value: String(factor),
        label: `${factor}× Display Scale`,
      })),
    ];
  }

  public setDisplayScale(scale: string | number): boolean {
    if (scale === 'fit' || scale === 'auto') {
      this.setAspectRatio('auto');
    } else if (scale === 'stretch' || scale === 'fill') {
      this.setAspectRatio('stretch');
    } else {
      const isEmbeddedPlayer =
        this._getDisplayTarget()?.tagName.toLowerCase() === 'ruffle-player';
      if (isEmbeddedPlayer) return false;
      if (scale === 'integer' || scale === 'pixel-perfect') {
        this.setAspectRatio('pixel-perfect');
        return true;
      }
      const factor =
        typeof scale === 'number'
          ? scale
          : /^[1-9][0-9]*$/.test(scale)
            ? Number(scale)
            : NaN;
      if (!Number.isSafeInteger(factor) || factor < 1) return false;
      this._aspectRatio = 'pixel-perfect';
      this._fixedDisplayScale = factor;
      this.updateLayout();
    }
    return true;
  }

  public get rotation(): number {
    return this._rotation;
  }

  public get currentShader(): string {
    return this._currentShader;
  }

  public async setShader(shader: string): Promise<void> {
    this._currentShader = shader;
    const canvas = this._getCanvas();
    if (!canvas) return;

    const s = (shader || 'disabled').toLowerCase().replace(/\.glslp$/, '');
    const parent = canvas.parentElement;

    const removeOverlay = () => {
      if (this._shaderOverlay && this._shaderOverlay.parentNode) {
        this._shaderOverlay.parentNode.removeChild(this._shaderOverlay);
      }
      this._shaderOverlay = null;
    };

    const ensureOverlay = (background: string, boxShadow = 'none') => {
      if (!parent || typeof document === 'undefined') return;
      if (getComputedStyle(parent).position === 'static') {
        parent.style.position = 'relative';
      }
      if (!this._shaderOverlay) {
        const el = document.createElement('div');
        el.setAttribute('data-retrokit-shader', 'true');
        el.style.position = 'absolute';
        el.style.inset = '0';
        el.style.pointerEvents = 'none';
        el.style.zIndex = '5';
        parent.appendChild(el);
        this._shaderOverlay = el;
      }
      this._shaderOverlay.style.background = background;
      this._shaderOverlay.style.boxShadow = boxShadow;
    };

    if (s === 'disabled' || s === 'none' || s === '') {
      removeOverlay();
      canvas.style.filter = 'none';
      canvas.style.imageRendering = 'auto';
    } else if (s === 'scanlines' || s.startsWith('crt-')) {
      canvas.style.filter =
        s === 'crt-geom'
          ? 'contrast(1.14) saturate(1.16) brightness(1.02)'
          : 'contrast(1.1) saturate(1.1) brightness(1.0)';
      canvas.style.imageRendering = 'pixelated';

      if (s === 'crt-aperture') {
        ensureOverlay(
          'repeating-linear-gradient(0deg, rgba(0,0,0,0.34) 0px, rgba(0,0,0,0.34) 1px, transparent 1px, transparent 3px), repeating-linear-gradient(90deg, rgba(255,0,0,0.04) 0px, rgba(0,255,0,0.04) 1px, rgba(0,0,255,0.04) 2px, transparent 3px)',
          'inset 0 0 48px rgba(0,0,0,0.45)',
        );
      } else if (s === 'crt-geom' || s === 'crt-mattias') {
        ensureOverlay(
          'repeating-linear-gradient(0deg, rgba(0,0,0,0.38) 0px, rgba(0,0,0,0.38) 1px, transparent 1px, transparent 3px)',
          'inset 0 0 70px rgba(0,0,0,0.6)',
        );
      } else {
        ensureOverlay(
          'repeating-linear-gradient(0deg, rgba(0,0,0,0.28) 0px, rgba(0,0,0,0.28) 1px, transparent 1px, transparent 3px)',
        );
      }
    } else if (s.includes('scalehq') || s === 'sabr') {
      removeOverlay();
      canvas.style.filter = 'contrast(1.08) saturate(1.1)';
      canvas.style.imageRendering = 'pixelated';
    } else if (s === 'bicubic') {
      removeOverlay();
      canvas.style.filter = 'contrast(1.02) saturate(1.04)';
      canvas.style.imageRendering = 'auto';
    } else if (s === 'mix-frames') {
      removeOverlay();
      canvas.style.filter = 'contrast(1.03) brightness(0.98)';
      canvas.style.imageRendering = 'auto';
    } else {
      removeOverlay();
      canvas.style.filter = 'none';
    }
  }

  private _getDisplayTarget(): HTMLElement | null {
    const canvas = this._getCanvas();
    if (!canvas) return null;
    if (canvas.style.display === 'none' && canvas.parentElement) {
      const ruffle = canvas.parentElement.querySelector(
        'ruffle-player',
      ) as HTMLElement | null;
      if (ruffle) return ruffle;
    }
    return canvas;
  }

  public setAspectRatio(
    mode: 'auto' | '4:3' | '16:9' | 'stretch' | 'pixel-perfect',
  ): void {
    this._aspectRatio = mode;
    this._fixedDisplayScale = null;
    this._displayReference = null;
    this.updateLayout();
  }

  private _displayBaseSize(canvas: HTMLCanvasElement): {
    width: number;
    height: number;
  } {
    const coreId = this._getAdapter()?.id;
    const native = coreId
      ? CoreRegistry.getCore(coreId)?.nativeDisplaySize
      : undefined;
    if (native) return native;
    if (this._fixedDisplayScale === null) {
      return { width: canvas.width || 240, height: canvas.height || 160 };
    }
    if (
      this._displayReference?.canvas !== canvas ||
      this._displayReference.coreId !== coreId
    ) {
      // Some WebGL frontends resize their drawing buffer to match CSS. Do not
      // feed that resized output back into the next application of the scale.
      this._displayReference = {
        canvas,
        coreId,
        width: canvas.width || 240,
        height: canvas.height || 160,
      };
    }
    return this._displayReference;
  }

  public updateLayout(): void {
    const canvas = this._getCanvas();
    if (!canvas || !canvas.style) return;

    // Attach ResizeObserver to canvas parent (re-observe if parent changed)
    if (typeof ResizeObserver !== 'undefined' && canvas.parentElement) {
      if (this._observedParent !== canvas.parentElement) {
        if (this._resizeObserver) {
          try {
            this._resizeObserver.disconnect();
          } catch (_) {}
          this._resizeObserver = null;
        }
        try {
          this._resizeObserver = new ResizeObserver(() => this.updateLayout());
          this._resizeObserver.observe(canvas.parentElement);
          this._observedParent = canvas.parentElement;
        } catch (_) {}
      }
    }

    const target = this._getDisplayTarget();
    if (!target) return;

    if (target.tagName.toLowerCase() === 'ruffle-player') {
      target.style.display = 'block';
      target.style.margin = 'auto';
      target.style.maxWidth = '100%';
      target.style.maxHeight = '100%';
      if (this._aspectRatio === 'stretch') {
        target.style.aspectRatio = 'unset';
        target.style.width = '100%';
        target.style.height = '100%';
        (target as any).config = {
          ...((target as any).config || {}),
          scale: 'exactFit',
        };
      } else {
        target.style.aspectRatio =
          this._aspectRatio === '4:3'
            ? '4 / 3'
            : this._aspectRatio === '16:9'
              ? '16 / 9'
              : 'unset';
        target.style.width = '100%';
        target.style.height = '100%';
        (target as any).config = {
          ...((target as any).config || {}),
          scale: 'showAll',
          letterbox: 'on',
        };
      }
      return;
    }

    if (this._aspectRatio === 'stretch') {
      canvas.style.aspectRatio = 'unset';
      canvas.style.width = '100%';
      canvas.style.height = '100%';
      canvas.style.maxWidth = '100%';
      canvas.style.maxHeight = '100%';
      canvas.style.objectFit = 'fill';
      return;
    }

    const parent = canvas.parentElement;
    const pW = parent
      ? parent.clientWidth
      : typeof window !== 'undefined'
        ? window.innerWidth
        : 800;
    const pH = parent
      ? parent.clientHeight
      : typeof window !== 'undefined'
        ? window.innerHeight
        : 600;

    const base = this._displayBaseSize(canvas);
    const explicitRatio =
      this._aspectRatio === '4:3'
        ? 4 / 3
        : this._aspectRatio === '16:9'
          ? 16 / 9
          : null;
    const width =
      explicitRatio === null ? base.width : base.height * explicitRatio;
    const height = base.height;
    const quarterTurn = this._rotation === 90 || this._rotation === 270;
    const fit = Math.min(
      pW / (quarterTurn ? height : width),
      pH / (quarterTurn ? width : height),
    );
    if (!(fit > 0)) return;

    // Fit and integer scaling use the same logical dimensions and both
    // constrain the visible rectangle. The core may independently resize
    // its drawing buffer to the CSS box; do not infer PSP aspect from it.
    const scale =
      this._aspectRatio === 'pixel-perfect' && fit >= 1
        ? Math.min(this._fixedDisplayScale ?? Infinity, Math.floor(fit))
        : fit;
    canvas.style.aspectRatio =
      this._aspectRatio === 'pixel-perfect' ? 'unset' : String(width / height);
    canvas.style.width = `${width * scale}px`;
    canvas.style.height = `${height * scale}px`;
    canvas.style.maxWidth = quarterTurn ? 'none' : '100%';
    canvas.style.maxHeight = quarterTurn ? 'none' : '100%';
    canvas.style.objectFit = 'contain';
  }

  public setRotation(degrees: 0 | 90 | 180 | 270): void {
    this._rotation = degrees;
    const target = this._getDisplayTarget();
    if (target) {
      target.style.transform = degrees === 0 ? 'none' : `rotate(${degrees}deg)`;
    }
    this.updateLayout();
  }

  public setVsync(_enabled: boolean): void {
    // Vsync in modern browsers is tied to requestAnimationFrame
  }

  public async takeScreenshot(
    format: 'image/png' | 'image/jpeg' | 'image/webp' = 'image/png',
    quality = 0.92,
  ): Promise<Blob> {
    const adapter = this._getAdapter() as any;
    if (adapter && typeof adapter.rawTakeScreenshot === 'function') {
      try {
        const rawBytes: Uint8Array | null = await adapter.rawTakeScreenshot();
        if (rawBytes && rawBytes.byteLength > 0) {
          const copy = new Uint8Array(rawBytes.byteLength);
          copy.set(rawBytes);
          return new Blob([copy.buffer], { type: 'image/png' });
        }
      } catch (_) {}
    }

    const canvas = this._getCanvas();
    if (!canvas) {
      throw new Error('[VideoManager] Canvas is not available.');
    }

    // Wait one animation frame so WebGL cores with preserveDrawingBuffer=false have a freshly rendered frame
    if (typeof requestAnimationFrame === 'function') {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
    }

    let sourceCanvas: HTMLCanvasElement = canvas;
    const dpr =
      typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    const displayW = Math.round((canvas.clientWidth || canvas.width) * dpr);
    const displayH = Math.round((canvas.clientHeight || canvas.height) * dpr);

    // Upscale low-res pixel-art canvases (e.g. PICO-8 128x128) to displayed resolution cleanly
    if (
      canvas.width > 0 &&
      canvas.height > 0 &&
      (displayW > canvas.width || displayH > canvas.height)
    ) {
      const offscreen = document.createElement('canvas');
      offscreen.width = displayW;
      offscreen.height = displayH;
      const ctx = offscreen.getContext('2d');
      if (ctx) {
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(canvas, 0, 0, displayW, displayH);
        sourceCanvas = offscreen;
      }
    }

    return new Promise<Blob>((resolve, reject) => {
      sourceCanvas.toBlob(
        (blob) => {
          if (blob) resolve(blob);
          else
            reject(
              new Error('[VideoManager] Failed to create screenshot blob.'),
            );
        },
        format,
        quality,
      );
    });
  }

  public getMetrics(): {
    internalWidth: number;
    internalHeight: number;
    fps: number;
  } {
    const adapter = this._getAdapter();
    const canvas = this._getCanvas();
    return {
      internalWidth: canvas?.width || 0,
      internalHeight: canvas?.height || 0,
      fps: adapter?.rawGetFrameMetrics?.()?.fps ?? (adapter?.rawGetFps() || 60),
    };
  }

  public clear(): void {
    const canvas = this._getCanvas();
    if (!canvas) return;

    try {
      const gl =
        canvas.getContext('webgl2') ||
        canvas.getContext('webgl') ||
        canvas.getContext('experimental-webgl');
      if (gl) {
        const glCtx = gl as WebGLRenderingContext;
        glCtx.clearColor(0.0, 0.0, 0.0, 1.0);
        glCtx.clear(
          glCtx.COLOR_BUFFER_BIT |
            glCtx.DEPTH_BUFFER_BIT |
            glCtx.STENCIL_BUFFER_BIT,
        );
        return;
      }
    } catch (_) {}

    try {
      // Avoid calling getContext('2d') on a canvas without a context as it permanently prevents WebGL creation.
      // Reassigning width clears the canvas buffer cleanly without binding any context.
      const w = canvas.width;
      const h = canvas.height;
      canvas.width = w;
      canvas.height = h;
    } catch (_) {}
  }

  public destroy(): void {
    if (this._onWindowResizeRef && typeof window !== 'undefined') {
      window.removeEventListener('resize', this._onWindowResizeRef);
      this._onWindowResizeRef = null;
    }
    if (this._resizeObserver) {
      try {
        this._resizeObserver.disconnect();
      } catch (_) {}
      this._resizeObserver = null;
    }
    this._observedParent = null;
    this._displayReference = null;
    if (this._shaderOverlay && this._shaderOverlay.parentNode) {
      this._shaderOverlay.parentNode.removeChild(this._shaderOverlay);
    }
    this._shaderOverlay = null;
    this.clear();
  }
}
