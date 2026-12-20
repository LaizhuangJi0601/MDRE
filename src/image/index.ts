/**
 * Shared image viewer module (zoom / rotate / pan), host agnostic.
 *
 * The module is a plain DOM component: it never imports project files, CSS,
 * Tauri or VS Code APIs. The host imports `viewer.css` separately, provides a
 * sized container and injects localized labels; blobs are rendered with an
 * `<img>` element so animated GIFs keep animating and SVG is treated as an
 * image (no script execution). Everything else (zoom limits, fit math,
 * rotation and pan clamping) is exported as pure functions for unit tests.
 */

// =====================================================================
// Constants and public types
// =====================================================================

export const MIN_ZOOM = 10;
export const MAX_ZOOM = 800;
/** Additive step of the +/- buttons and of Ctrl+wheel, in percentage points. */
export const ZOOM_STEP = 10;
/** Inset kept free around the image in "fit" mode, in CSS pixels. */
export const FIT_PADDING = 24;
/** At or above this zoom the "drag to pan" hint is shown. */
export const PAN_HINT_ZOOM = 250;
/** Single side above this is considered a large image. */
export const LARGE_IMAGE_MAX_SIDE = 12000;
/** Total pixels above this is considered a large image. */
export const LARGE_IMAGE_MAX_PIXELS = 80_000_000;

export type ImageRotation = 0 | 90 | 180 | 270;
export type ImageFitMode = 'fit' | 'actual' | 'custom';

/** Localized UI strings. Missing keys fall back to the English defaults. */
export type ImageLabels = {
  zoomIn: string;
  zoomOut: string;
  fit: string;
  actual: string;
  rotateLeft: string;
  rotateRight: string;
  reset: string;
  loading: string;
  error: string;
  panHint: string;
  /** Non fatal warning shown for very large images. */
  largeImage?: string;
};

export type ImageInput = {
  /** Raw file bytes, or an already built Blob. */
  bytes: ArrayBuffer | Blob;
  /** MIME type supplied by the host, e.g. `image/svg+xml`. */
  mime: string;
  /** Optional file name, used for the image `alt` text. */
  name?: string;
};

export const DEFAULT_IMAGE_LABELS: Readonly<ImageLabels> = Object.freeze({
  zoomIn: 'Zoom in',
  zoomOut: 'Zoom out',
  fit: 'Fit',
  actual: '1:1',
  rotateLeft: 'Rotate left',
  rotateRight: 'Rotate right',
  reset: 'Reset',
  loading: 'Loading image',
  error: 'Unable to load the image',
  panHint: 'Drag to pan',
  largeImage: 'Very large image - zooming and panning may be slow',
});

type FitMode = ImageFitMode;
type Size = { width: number; height: number };
type Point = { x: number; y: number };

type StatusState =
  | { kind: 'hidden' }
  | { kind: 'loading' }
  | { kind: 'error'; detail: string };

// =====================================================================
// Pure geometry helpers (unit tested)
// =====================================================================

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) {
    return min;
  }
  const clamped = Math.min(max, Math.max(min, value));
  // Avoid returning negative zero, which makes deep equality checks surprising.
  return clamped === 0 ? 0 : clamped;
}

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Clamp a zoom percentage into the supported 10% - 800% range. */
export function clampZoom(percent: number): number {
  if (!Number.isFinite(percent)) {
    return MIN_ZOOM;
  }
  return roundTo(clampNumber(percent, MIN_ZOOM, MAX_ZOOM), 2);
}

/** Add `steps` zoom steps (+/-10 percentage points each) and clamp. */
export function stepZoom(percent: number, steps: number): number {
  const delta = Number.isFinite(steps) ? steps : 0;
  return clampZoom(clampZoom(percent) + delta * ZOOM_STEP);
}

/** Normalize any angle to 0 / 90 / 180 / 270 degrees. */
export function normalizeRotation(degrees: number): ImageRotation {
  if (!Number.isFinite(degrees)) {
    return 0;
  }
  const normalized = ((Math.round(degrees / 90) * 90) % 360 + 360) % 360;
  return normalized as ImageRotation;
}

/** On-screen dimensions of the image after rotation (before scaling). */
export function rotatedDimensions(width: number, height: number, rotation: number): Size {
  const normalized = normalizeRotation(rotation);
  return normalized === 90 || normalized === 270
    ? { width: height, height: width }
    : { width, height };
}

/** Displayed size in CSS pixels for a rotation and a zoom percentage. */
export function displayedSize(
  imageWidth: number,
  imageHeight: number,
  rotation: number,
  zoomPercent: number,
): Size {
  const rotated = rotatedDimensions(imageWidth, imageHeight, rotation);
  const scale = clampZoom(zoomPercent) / 100;
  return { width: rotated.width * scale, height: rotated.height * scale };
}

/**
 * Zoom percentage that makes the rotated image fit inside the viewport
 * (minus `FIT_PADDING` on every side), clamped to the zoom limits.
 */
export function computeFitZoom(
  imageWidth: number,
  imageHeight: number,
  rotation: number,
  viewportWidth: number,
  viewportHeight: number,
  padding = FIT_PADDING,
): number {
  const rotated = rotatedDimensions(imageWidth, imageHeight, rotation);
  if (!(rotated.width > 0) || !(rotated.height > 0)) {
    return 100;
  }
  const availableWidth = Math.max(1, viewportWidth - padding * 2);
  const availableHeight = Math.max(1, viewportHeight - padding * 2);
  const ratio = Math.min(availableWidth / rotated.width, availableHeight / rotated.height);
  return clampZoom(roundTo(ratio * 100, 2));
}

/**
 * Clamp a pan offset (of the image center relative to the viewport center) so
 * the image never leaves a gap when it is larger than the viewport and stays
 * centered when it is smaller.
 */
export function clampPan(
  panX: number,
  panY: number,
  displayedWidth: number,
  displayedHeight: number,
  viewportWidth: number,
  viewportHeight: number,
): Point {
  const limitX = Math.max(0, (displayedWidth - viewportWidth) / 2);
  const limitY = Math.max(0, (displayedHeight - viewportHeight) / 2);
  return {
    x: clampNumber(panX, -limitX, limitX),
    y: clampNumber(panY, -limitY, limitY),
  };
}

/**
 * New pan offset that keeps the image point under the cursor anchored while
 * zooming. `cursorX` / `cursorY` are relative to the viewport center and
 * `scaleRatio` is `newZoom / oldZoom`.
 */
export function anchorPan(
  panX: number,
  panY: number,
  cursorX: number,
  cursorY: number,
  scaleRatio: number,
): Point {
  const ratio = Number.isFinite(scaleRatio) && scaleRatio > 0 ? scaleRatio : 1;
  return {
    x: cursorX - (cursorX - panX) * ratio,
    y: cursorY - (cursorY - panY) * ratio,
  };
}

/** True when an image should show the large image performance warning. */
export function isLargeImage(width: number, height: number): boolean {
  if (!(width > 0) || !(height > 0)) {
    return false;
  }
  return (
    width > LARGE_IMAGE_MAX_SIDE ||
    height > LARGE_IMAGE_MAX_SIDE ||
    width * height > LARGE_IMAGE_MAX_PIXELS
  );
}

/** Format a zoom percentage for the HUD ("100" or "52.3"). */
export function formatZoom(percent: number): string {
  const value = roundTo(clampZoom(percent), 1);
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

// =====================================================================
// Viewer
// =====================================================================

type DragState = {
  pointerId: number;
  startX: number;
  startY: number;
  panX: number;
  panY: number;
};

/**
 * Zoomable / rotatable / pannable image viewer.
 *
 * ```ts
 * import { ImageViewer } from './image';
 * import './image/viewer.css';
 *
 * const viewer = new ImageViewer(host, { fit: 'Fit' });
 * await viewer.open({ bytes, mime: 'image/png', name: 'a.png' });
 * ```
 */
export class ImageViewer {
  private readonly host: HTMLElement;
  private readonly root: HTMLDivElement;
  private readonly viewport: HTMLDivElement;
  private readonly stage: HTMLDivElement;
  private readonly image: HTMLImageElement;
  private readonly hud: HTMLDivElement;
  private readonly hudHost: HTMLElement | null;
  private readonly zoomOutButton: HTMLButtonElement;
  private readonly zoomValue: HTMLSpanElement;
  private readonly zoomInButton: HTMLButtonElement;
  private readonly fitButton: HTMLButtonElement;
  private readonly actualButton: HTMLButtonElement;
  private readonly rotateLeftButton: HTMLButtonElement;
  private readonly rotateRightButton: HTMLButtonElement;
  private readonly resetButton: HTMLButtonElement;
  private readonly panHint: HTMLDivElement;
  private readonly warning: HTMLDivElement;
  private readonly status: HTMLDivElement;
  private readonly statusText: HTMLDivElement;
  private readonly statusDetail: HTMLDivElement;

  private labels: ImageLabels;
  private statusState: StatusState = { kind: 'hidden' };

  private destroyed = false;
  private openToken = 0;
  private blobUrl: string | null = null;
  private imageWidth = 0;
  private imageHeight = 0;
  private zoom = 100;
  private rotation: ImageRotation = 0;
  private mode: FitMode = 'fit';
  private panX = 0;
  private panY = 0;
  private viewportWidth = 0;
  private viewportHeight = 0;
  private drag: DragState | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private pendingLoadReject: ((error: Error) => void) | null = null;

  constructor(host: HTMLElement, labels: Partial<ImageLabels> = {}, hudHost: HTMLElement | null = null) {
    this.host = host;
    this.hudHost = hudHost;
    this.labels = mergeImageLabels(labels);

    host.classList.add('mdre-image-host');
    this.root = createElement('div', 'mdre-image-viewer');
    this.viewport = createElement('div', 'mdre-image-viewport', this.root);
    this.viewport.tabIndex = 0;
    this.stage = createElement('div', 'mdre-image-stage', this.viewport);
    this.image = document.createElement('img');
    this.image.className = 'mdre-image-content';
    this.image.draggable = false;
    this.image.decoding = 'async';
    this.image.alt = '';
    this.stage.appendChild(this.image);

    this.panHint = createElement('div', 'mdre-image-hint', this.root);
    this.panHint.hidden = true;
    this.warning = createElement('div', 'mdre-image-warning', this.root);
    this.warning.hidden = true;

    this.hud = createElement('div', hudHost ? 'mdre-image-hud mdre-image-title-controls' : 'mdre-image-hud', hudHost ?? this.root);
    this.hud.hidden = true;
    this.zoomOutButton = createButton('mdre-image-button', this.hud, '\u2212');
    this.zoomValue = createElement('span', 'mdre-image-zoom-value', this.hud);
    this.zoomValue.setAttribute('aria-live', 'polite');
    this.zoomInButton = createButton('mdre-image-button', this.hud, '+');
    this.fitButton = createButton('mdre-image-text-button', this.hud);
    this.actualButton = createButton('mdre-image-text-button', this.hud);
    this.rotateLeftButton = createButton('mdre-image-button', this.hud, '\u21ba');
    this.rotateRightButton = createButton('mdre-image-button', this.hud, '\u21bb');
    this.resetButton = createButton('mdre-image-text-button', this.hud);

    this.status = createElement('div', 'mdre-image-status', this.root);
    this.status.hidden = true;
    this.status.setAttribute('role', 'status');
    createElement('div', 'mdre-image-spinner', this.status);
    this.statusText = createElement('div', 'mdre-image-status-text', this.status);
    this.statusDetail = createElement('div', 'mdre-image-status-detail', this.status);

    host.appendChild(this.root);

    this.root.addEventListener('wheel', this.handleWheel, { passive: false });
    this.viewport.addEventListener('pointerdown', this.handlePointerDown);
    this.viewport.addEventListener('pointermove', this.handlePointerMove);
    this.viewport.addEventListener('pointerup', this.handlePointerUp);
    this.viewport.addEventListener('pointercancel', this.handlePointerUp);
    this.viewport.addEventListener('dblclick', this.handleDoubleClick);
    this.zoomOutButton.addEventListener('click', this.handleZoomOut);
    this.zoomInButton.addEventListener('click', this.handleZoomIn);
    this.fitButton.addEventListener('click', this.handleFit);
    this.actualButton.addEventListener('click', this.handleActualSize);
    this.rotateLeftButton.addEventListener('click', this.handleRotateLeft);
    this.rotateRightButton.addEventListener('click', this.handleRotateRight);
    this.resetButton.addEventListener('click', this.handleReset);

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.handleResize());
      this.resizeObserver.observe(this.root);
    }
    this.renderLabels();
    this.updateHud();
  }

  // ------------------------------------------------------------------
  // Public API
  // ------------------------------------------------------------------

  /**
   * Load and display an image. Resolves with its natural pixel size; rejects
   * with a readable `Error` when the bytes cannot be decoded (the error is
   * also shown in the built in overlay).
   */
  async open(input: ImageInput): Promise<{ width: number; height: number }> {
    if (this.destroyed) {
      throw new Error('ImageViewer has been destroyed.');
    }
    this.close();
    const token = ++this.openToken;
    this.statusState = { kind: 'loading' };
    this.renderStatus();

    let url: string | null = null;
    try {
      const blob = toBlob(input);
      url = URL.createObjectURL(blob);
      this.blobUrl = url;
      this.image.alt = input.name ?? '';
      this.image.src = url;
      const size = await this.waitForImage(token);
      if (token !== this.openToken || this.destroyed) {
        throw new Error('Image open was cancelled.');
      }
      this.imageWidth = size.width;
      this.imageHeight = size.height;
      this.rotation = 0;
      this.panX = 0;
      this.panY = 0;
      this.mode = 'fit';
      this.measureViewport();
      this.zoom =
        this.viewportWidth > 0 && this.viewportHeight > 0
          ? computeFitZoom(this.imageWidth, this.imageHeight, 0, this.viewportWidth, this.viewportHeight)
          : 100;
      this.root.classList.add('has-image');
      this.updateWarning();
      this.hideStatus();
      this.applyTransform();
      this.updateHud();
      return { width: size.width, height: size.height };
    } catch (error) {
      if (url !== null) {
        URL.revokeObjectURL(url);
        if (this.blobUrl === url) {
          this.blobUrl = null;
        }
      }
      if (token === this.openToken && !this.destroyed) {
        this.image.removeAttribute('src');
        const message = error instanceof Error ? error.message : String(error);
        this.statusState = { kind: 'error', detail: message };
        this.renderStatus();
        this.updateHud();
      }
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  /** Release the current image (and its Blob URL) but keep the viewer alive. */
  close(): void {
    if (this.destroyed) {
      return;
    }
    this.openToken += 1;
    this.pendingLoadReject?.(new Error('Image open was cancelled.'));
    this.pendingLoadReject = null;
    this.releaseBlobUrl();
    this.image.removeAttribute('src');
    this.image.alt = '';
    this.imageWidth = 0;
    this.imageHeight = 0;
    this.zoom = 100;
    this.rotation = 0;
    this.mode = 'fit';
    this.panX = 0;
    this.panY = 0;
    this.drag = null;
    this.root.classList.remove('has-image');
    this.root.classList.remove('is-dragging');
    this.root.classList.remove('is-pannable');
    this.stage.style.width = '0px';
    this.stage.style.height = '0px';
    this.image.style.width = '0px';
    this.image.style.height = '0px';
    this.statusState = { kind: 'hidden' };
    this.renderStatus();
    this.warning.hidden = true;
    this.panHint.hidden = true;
    this.updateHud();
  }

  /** Remove the viewer from its host and detach every listener observer. */
  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.close();
    this.destroyed = true;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.root.removeEventListener('wheel', this.handleWheel);
    this.viewport.removeEventListener('pointerdown', this.handlePointerDown);
    this.viewport.removeEventListener('pointermove', this.handlePointerMove);
    this.viewport.removeEventListener('pointerup', this.handlePointerUp);
    this.viewport.removeEventListener('pointercancel', this.handlePointerUp);
    this.viewport.removeEventListener('dblclick', this.handleDoubleClick);
    this.zoomOutButton.removeEventListener('click', this.handleZoomOut);
    this.zoomInButton.removeEventListener('click', this.handleZoomIn);
    this.fitButton.removeEventListener('click', this.handleFit);
    this.actualButton.removeEventListener('click', this.handleActualSize);
    this.rotateLeftButton.removeEventListener('click', this.handleRotateLeft);
    this.rotateRightButton.removeEventListener('click', this.handleRotateRight);
    this.resetButton.removeEventListener('click', this.handleReset);
    this.root.remove();
    if (this.hudHost) this.hud.remove();
    this.host.classList.remove('mdre-image-host');
  }

  /** Merge host provided labels over the English defaults. */
  setLabels(labels: Partial<ImageLabels>): void {
    this.labels = mergeImageLabels(labels);
    this.renderLabels();
    this.updateWarning();
  }

  /** Set the zoom percentage (clamped to 10% - 800%). Switches to custom mode. */
  setZoom(percent: number): void {
    if (!this.hasImage) {
      this.zoom = clampZoom(percent);
      this.updateHud();
      return;
    }
    this.applyZoom(clampZoom(percent), null);
  }

  getZoom(): number {
    return this.zoom;
  }

  zoomIn(): void {
    if (!this.hasImage) {
      return;
    }
    this.applyZoom(stepZoom(this.zoom, 1), null);
  }

  zoomOut(): void {
    if (!this.hasImage) {
      return;
    }
    this.applyZoom(stepZoom(this.zoom, -1), null);
  }

  /** Fit the whole rotated image inside the viewport. */
  fit(): void {
    this.mode = 'fit';
    this.panX = 0;
    this.panY = 0;
    this.measureViewport();
    if (this.hasImage && this.viewportWidth > 0 && this.viewportHeight > 0) {
      this.zoom = computeFitZoom(
        this.imageWidth,
        this.imageHeight,
        this.rotation,
        this.viewportWidth,
        this.viewportHeight,
      );
    }
    this.applyTransform();
    this.updateHud();
  }

  /** Show the image at 100% (one image pixel per CSS pixel). */
  actualSize(): void {
    this.mode = 'actual';
    this.zoom = 100;
    this.panX = 0;
    this.panY = 0;
    this.applyTransform();
    this.updateHud();
  }

  rotateLeft(): void {
    this.setRotation(normalizeRotation(this.rotation - 90));
  }

  rotateRight(): void {
    this.setRotation(normalizeRotation(this.rotation + 90));
  }

  /** Rotate clockwise; 360 is equivalent to 0. */
  setRotation(degrees: number): void {
    const rotation = normalizeRotation(degrees);
    if (rotation === this.rotation) {
      return;
    }
    this.rotation = rotation;
    this.panX = 0;
    this.panY = 0;
    if (this.hasImage && this.mode === 'fit') {
      this.measureViewport();
      if (this.viewportWidth > 0 && this.viewportHeight > 0) {
        this.zoom = computeFitZoom(
          this.imageWidth,
          this.imageHeight,
          this.rotation,
          this.viewportWidth,
          this.viewportHeight,
        );
      }
    }
    this.applyTransform();
    this.updateHud();
  }

  getRotation(): ImageRotation {
    return this.rotation;
  }

  getFitMode(): FitMode {
    return this.mode;
  }

  /** Restore the initial fit state: clear rotation/pan and fit the full image again. */
  reset(): void {
    this.handleReset();
  }

  // ------------------------------------------------------------------
  // Internals
  // ------------------------------------------------------------------

  private get hasImage(): boolean {
    return this.imageWidth > 0 && this.imageHeight > 0;
  }

  private waitForImage(token: number): Promise<{ width: number; height: number }> {
    return new Promise<{ width: number; height: number }>((resolve, reject) => {
      const image = this.image;
      let settled = false;
      let rejectPending: ((error: Error) => void) | null = null;
      const cleanup = (): void => {
        image.removeEventListener('load', onLoad);
        image.removeEventListener('error', onError);
        if (this.pendingLoadReject === rejectPending) {
          this.pendingLoadReject = null;
        }
      };
      const finish = (error: Error | null): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        if (token !== this.openToken || this.destroyed) {
          reject(new Error('Image open was cancelled.'));
          return;
        }
        if (error) {
          reject(error);
          return;
        }
        const width = image.naturalWidth || image.width;
        const height = image.naturalHeight || image.height;
        if (!(width > 0) || !(height > 0)) {
          reject(new Error('The image has no valid dimensions.'));
          return;
        }
        resolve({ width, height });
      };
      const onLoad = (): void => finish(null);
      const onError = (): void => finish(new Error('The image format is not supported or the data is corrupt.'));
      rejectPending = (error: Error): void => finish(error);
      this.pendingLoadReject = rejectPending;
      image.addEventListener('load', onLoad);
      image.addEventListener('error', onError);
      // A cached image may already be complete before the listeners attach.
      if (image.complete) {
        if (image.naturalWidth > 0) {
          finish(null);
        } else if (image.currentSrc) {
          finish(new Error('The image format is not supported or the data is corrupt.'));
        }
      }
    });
  }

  private releaseBlobUrl(): void {
    if (this.blobUrl !== null) {
      URL.revokeObjectURL(this.blobUrl);
      this.blobUrl = null;
    }
  }

  private measureViewport(): void {
    this.viewportWidth = this.viewport.clientWidth;
    this.viewportHeight = this.viewport.clientHeight;
  }

  private applyZoom(nextZoom: number, cursor: Point | null): void {
    const target = clampZoom(nextZoom);
    if (!this.hasImage) {
      this.zoom = target;
      return;
    }
    if (target === this.zoom) {
      this.mode = 'custom';
      this.updateHud();
      return;
    }
    const ratio = target / this.zoom;
    const anchor = cursor ?? { x: 0, y: 0 };
    const next = anchorPan(this.panX, this.panY, anchor.x, anchor.y, ratio);
    this.zoom = target;
    this.mode = 'custom';
    this.panX = next.x;
    this.panY = next.y;
    this.applyTransform();
    this.updateHud();
  }

  private applyTransform(): void {
    this.measureViewport();
    if (!this.hasImage || this.destroyed) {
      return;
    }
    const displayed = displayedSize(this.imageWidth, this.imageHeight, this.rotation, this.zoom);
    const clamped = clampPan(
      this.panX,
      this.panY,
      displayed.width,
      displayed.height,
      this.viewportWidth,
      this.viewportHeight,
    );
    this.panX = clamped.x;
    this.panY = clamped.y;
    const scale = this.zoom / 100;
    const imageWidth = this.imageWidth * scale;
    const imageHeight = this.imageHeight * scale;
    const stageLeft = (this.viewportWidth - displayed.width) / 2 + this.panX;
    const stageTop = (this.viewportHeight - displayed.height) / 2 + this.panY;
    this.stage.style.width = `${displayed.width}px`;
    this.stage.style.height = `${displayed.height}px`;
    this.stage.style.left = `${stageLeft}px`;
    this.stage.style.top = `${stageTop}px`;
    this.image.style.width = `${imageWidth}px`;
    this.image.style.height = `${imageHeight}px`;
    this.image.style.left = `${(displayed.width - imageWidth) / 2}px`;
    this.image.style.top = `${(displayed.height - imageHeight) / 2}px`;
    this.image.style.transform = `rotate(${this.rotation}deg)`;
    const pannable =
      displayed.width > this.viewportWidth + 0.5 || displayed.height > this.viewportHeight + 0.5;
    this.root.classList.toggle('is-pannable', pannable);
  }

  private updateHud(): void {
    const visible = this.hasImage && !this.destroyed;
    this.hud.hidden = this.hudHost ? false : !visible;
    this.panHint.hidden = !visible || this.zoom < PAN_HINT_ZOOM;
    this.zoomValue.textContent = `${formatZoom(this.zoom)}%`;
    this.zoomOutButton.disabled = !visible || this.zoom <= MIN_ZOOM;
    this.zoomInButton.disabled = !visible || this.zoom >= MAX_ZOOM;
    this.fitButton.classList.toggle('is-active', this.mode === 'fit');
    this.actualButton.classList.toggle('is-active', this.mode === 'actual');
    this.fitButton.setAttribute('aria-pressed', String(this.mode === 'fit'));
    this.actualButton.setAttribute('aria-pressed', String(this.mode === 'actual'));
  }

  private updateWarning(): void {
    const visible = this.hasImage && isLargeImage(this.imageWidth, this.imageHeight);
    this.warning.hidden = !visible;
    this.warning.textContent = visible ? this.labels.largeImage ?? DEFAULT_IMAGE_LABELS.largeImage ?? '' : '';
  }

  private renderStatus(): void {
    const state = this.statusState;
    if (state.kind === 'hidden') {
      this.status.hidden = true;
      return;
    }
    this.status.hidden = false;
    this.status.classList.toggle('is-error', state.kind === 'error');
    if (state.kind === 'loading') {
      this.statusText.textContent = this.labels.loading;
      this.statusDetail.hidden = true;
      this.statusDetail.textContent = '';
      return;
    }
    this.statusText.textContent = this.labels.error;
    this.statusDetail.hidden = false;
    this.statusDetail.textContent = state.detail;
  }

  private hideStatus(): void {
    this.statusState = { kind: 'hidden' };
    this.renderStatus();
  }

  private renderLabels(): void {
    this.zoomInButton.setAttribute('aria-label', this.labels.zoomIn);
    this.zoomInButton.title = this.labels.zoomIn;
    this.zoomOutButton.setAttribute('aria-label', this.labels.zoomOut);
    this.zoomOutButton.title = this.labels.zoomOut;
    this.fitButton.textContent = this.labels.fit;
    this.fitButton.setAttribute('aria-label', this.labels.fit);
    this.fitButton.title = this.labels.fit;
    this.actualButton.textContent = this.labels.actual;
    this.actualButton.setAttribute('aria-label', this.labels.actual);
    this.actualButton.title = this.labels.actual;
    this.rotateLeftButton.setAttribute('aria-label', this.labels.rotateLeft);
    this.rotateLeftButton.title = this.labels.rotateLeft;
    this.rotateRightButton.setAttribute('aria-label', this.labels.rotateRight);
    this.rotateRightButton.title = this.labels.rotateRight;
    this.resetButton.textContent = this.labels.reset;
    this.resetButton.setAttribute('aria-label', this.labels.reset);
    this.resetButton.title = this.labels.reset;
    this.panHint.textContent = this.labels.panHint;
    this.renderStatus();
  }

  private handleResize = (): void => {
    if (!this.hasImage || this.destroyed) {
      return;
    }
    this.measureViewport();
    if (this.mode === 'fit') {
      this.zoom = computeFitZoom(
        this.imageWidth,
        this.imageHeight,
        this.rotation,
        this.viewportWidth,
        this.viewportHeight,
      );
      this.panX = 0;
      this.panY = 0;
    }
    this.applyTransform();
    this.updateHud();
  };

  private handleWheel = (event: WheelEvent): void => {
    if (!this.hasImage || this.destroyed) {
      return;
    }
    if (event.ctrlKey) {
      if (event.shiftKey) return;
      event.preventDefault();
      const direction = event.deltaY > 0 ? -1 : event.deltaY < 0 ? 1 : 0;
      if (direction === 0) {
        return;
      }
      const rect = this.viewport.getBoundingClientRect();
      const cursor: Point = {
        x: event.clientX - rect.left - rect.width / 2,
        y: event.clientY - rect.top - rect.height / 2,
      };
      const next = stepZoom(this.zoom, direction * 3);
      if (next === this.zoom) {
        return;
      }
      this.applyZoom(next, cursor);
      return;
    }
    const displayed = displayedSize(this.imageWidth, this.imageHeight, this.rotation, this.zoom);
    const overflowing =
      displayed.width > this.viewportWidth + 0.5 || displayed.height > this.viewportHeight + 0.5;
    if (!overflowing) {
      return;
    }
    event.preventDefault();
    const deltaX = Number.isFinite(event.deltaX) ? event.deltaX : 0;
    const deltaY = Number.isFinite(event.deltaY) ? event.deltaY : 0;
    this.panX -= deltaX;
    this.panY -= deltaY;
    this.applyTransform();
  };

  private handlePointerDown = (event: PointerEvent): void => {
    if (!this.hasImage || this.destroyed || event.button !== 0) {
      return;
    }
    this.drag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      panX: this.panX,
      panY: this.panY,
    };
    this.root.classList.add('is-dragging');
    if (typeof this.viewport.setPointerCapture === 'function') {
      try {
        this.viewport.setPointerCapture(event.pointerId);
      } catch {
        // Capture is best effort; dragging still works with plain moves.
      }
    }
    event.preventDefault();
  };

  private handlePointerMove = (event: PointerEvent): void => {
    const drag = this.drag;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }
    this.panX = drag.panX + (event.clientX - drag.startX);
    this.panY = drag.panY + (event.clientY - drag.startY);
    this.applyTransform();
    event.preventDefault();
  };

  private handlePointerUp = (event: PointerEvent): void => {
    const drag = this.drag;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }
    this.drag = null;
    this.root.classList.remove('is-dragging');
    if (typeof this.viewport.releasePointerCapture === 'function') {
      try {
        this.viewport.releasePointerCapture(event.pointerId);
      } catch {
        // Already released.
      }
    }
  };

  private handleDoubleClick = (): void => {
    if (!this.hasImage) {
      return;
    }
    if (this.mode === 'actual') {
      this.fit();
    } else {
      this.actualSize();
    }
  };

  private handleZoomIn = (): void => {
    this.zoomIn();
  };

  private handleZoomOut = (): void => {
    this.zoomOut();
  };

  private handleFit = (): void => {
    this.fit();
  };

  private handleActualSize = (): void => {
    this.actualSize();
  };

  private handleRotateLeft = (): void => {
    this.rotateLeft();
  };

  private handleRotateRight = (): void => {
    this.rotateRight();
  };

  private handleReset = (): void => {
    this.mode = 'fit';
    this.rotation = 0;
    this.panX = 0;
    this.panY = 0;
    this.measureViewport();
    if (this.hasImage && this.viewportWidth > 0 && this.viewportHeight > 0) {
      this.zoom = computeFitZoom(
        this.imageWidth,
        this.imageHeight,
        0,
        this.viewportWidth,
        this.viewportHeight,
      );
    }
    this.applyTransform();
    this.updateHud();
  };
}

// =====================================================================
// Small helpers
// =====================================================================

function mergeImageLabels(patch: Partial<ImageLabels> | null | undefined): ImageLabels {
  const merged: ImageLabels = { ...DEFAULT_IMAGE_LABELS };
  if (!patch) {
    return merged;
  }
  for (const key of Object.keys(DEFAULT_IMAGE_LABELS) as (keyof ImageLabels)[]) {
    const value = patch[key];
    if (typeof value === 'string') {
      merged[key] = value;
    }
  }
  return merged;
}

function toBlob(input: ImageInput): Blob {
  if (input.bytes instanceof Blob) {
    if (input.mime && input.bytes.type !== input.mime) {
      return new Blob([input.bytes], { type: input.mime });
    }
    return input.bytes;
  }
  return new Blob([input.bytes], { type: input.mime || 'application/octet-stream' });
}

function createElement<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  parent?: HTMLElement,
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  element.className = className;
  if (parent) {
    parent.appendChild(element);
  }
  return element;
}

function createButton(className: string, parent: HTMLElement, text?: string): HTMLButtonElement {
  const button = createElement('button', className, parent);
  button.type = 'button';
  if (text !== undefined) {
    button.textContent = text;
  }
  return button;
}
