import { computeAspectCrop } from '../utils/geometry.js';
import {
  computeMaxDimensionForMegapixels,
  getEncoderMaxDimension,
} from '../utils/resolution.js';
import { WebGLImageProcessor } from './webgl-processor.js';
import {
  COLOR_PROFILES,
  STABILIZATION_MODES,
  alignBitmapBurst,
  applyStabilizedInsetToCrop,
  computeProDevelopProfile,
  drawAlignedFrameToCanvas,
  normalizeColorProfile,
  normalizeStabilizationMode,
  summarizeAlignmentPlan,
} from './frame-aligner.js';
import {
  AVIF_DEFAULT_OPTIONS,
  AVIF_MIME_TYPE,
  JPEG_MIME_TYPE,
  canvasToEncodedBlob,
  encodeAvifFromRgba,
  encodeAvifWithWebCodecs,
  isValidAvifBytes,
  resolveOutputFormat,
  supportsNativeCanvasAvif,
  supportsWebCodecsAv1,
  warmupAvifEncoder,
} from './avif-encoder.js';
import {
  packRgbaToRgb24,
  unpackRgb24ToRgba,
} from './avif-grid-muxer.js';

const JPEG_QUALITY = 0.96;

/**
 * Coordinates image processing across Web Worker (preferred) and main-thread WebGL / Canvas2D fallback.
 */
export class ImagePipeline {
  constructor(platform) {
    this.platform = platform;
    this.worker = null;
    this.avifCoordinator = null;
    this.avifWorkers = [];
    this.mainWebGL = null;
    this.pending = new Map();
    this.avifPending = new Map();
    this.nextJobId = 1;
    this.maxTextureSize = 4096;
    this.supportsNativeAvif = false;
    this.supportsWebCodecsAv1 = false;
    this.onCapabilitiesChange = null;
    this._initWorker();
  }

  _terminateAvifWorkers() {
    for (const [, entry] of this.avifPending) {
      entry.resolve({ ok: false, error: 'AVIF worker terminated' });
    }
    this.avifPending.clear();
    if (this.avifCoordinator) {
      try {
        this.avifCoordinator.terminate();
      } catch {
        // ignore
      }
      this.avifCoordinator = null;
    }
    for (const w of this.avifWorkers) {
      try {
        w.terminate();
      } catch {
        // ignore
      }
    }
    this.avifWorkers = [];
  }

  _initAvifTileWorkers() {
    if (!this.worker || typeof Worker !== 'function') return;
    try {
      const coordinator = new Worker(
        new URL('../workers/avif-tile.worker.js', import.meta.url),
        { type: 'module' }
      );
      coordinator.addEventListener('message', (event) => {
        const data = event.data;
        if (!data || !this.avifPending.has(data.id)) return;
        const { resolve } = this.avifPending.get(data.id);
        this.avifPending.delete(data.id);
        resolve(data);
      });
      coordinator.addEventListener('error', () => {
        for (const [, entry] of this.avifPending) {
          entry.resolve({ ok: false, error: 'AVIF coordinator worker error' });
        }
        this.avifPending.clear();
        this._terminateAvifWorkers();
      });
      this.avifCoordinator = coordinator;
    } catch {
      this.avifCoordinator = null;
      return;
    }

    if (typeof MessageChannel !== 'function') return;
    const hwCores =
      typeof navigator !== 'undefined' && Number.isFinite(navigator.hardwareConcurrency)
        ? Math.floor(navigator.hardwareConcurrency)
        : 2;
    // Safari on 6-core iPhones clamps hardwareConcurrency to 4; with finer work-stealing tiles
    // each worker uses ~3x less RAM so 6 auxiliary workers saturate both P-cores and E-cores
    // while keeping the coordinator non-blocking for zero-stall work-stealing dispatch.
    const effectiveCores = this.platform.isIOS && hwCores >= 4 ? Math.max(6, hwCores) : hwCores;
    const maxWorkers = 6;
    const extraCount =
      effectiveCores >= 4
        ? Math.min(maxWorkers, effectiveCores)
        : Math.max(0, effectiveCores - 1);
    for (let i = 0; i < extraCount; i++) {
      try {
        const portId = i + 1;
        const tileWorker = new Worker(
          new URL('../workers/avif-tile.worker.js', import.meta.url),
          { type: 'module' }
        );
        const channel = new MessageChannel();
        tileWorker.addEventListener('error', () => {
          try {
            this.avifCoordinator?.postMessage({ type: 'detach-tile-port', portId });
          } catch {
            // ignore
          }
          try {
            tileWorker.terminate();
          } catch {
            // ignore
          }
          this.avifWorkers = this.avifWorkers.filter((w) => w !== tileWorker);
        });
        tileWorker.postMessage({ type: 'attach-port', port: channel.port2 }, [channel.port2]);
        this.avifCoordinator.postMessage(
          { type: 'attach-tile-port', portId, port: channel.port1 },
          [channel.port1]
        );
        this.avifWorkers.push(tileWorker);
      } catch {
        // Non-fatal: remaining workers or single-worker encoder still work seamlessly
        break;
      }
    }
  }

  _initWorker() {
    if (!this.platform.supportsWorker) return;
    try {
      this.worker = new Worker(
        new URL('../workers/image-processor.worker.js', import.meta.url),
        { type: 'module' }
      );
      this.worker.addEventListener('message', (event) => {
        const data = event.data;
        if (data?.type === 'capabilities') {
          if (typeof data.maxTextureSize === 'number' && data.maxTextureSize > 0) {
            this.maxTextureSize = data.maxTextureSize;
          }
          this.supportsNativeAvif = Boolean(data.supportsNativeAvif);
          this.supportsWebCodecsAv1 = Boolean(data.supportsWebCodecsAv1);
          if (this.supportsNativeAvif || this.supportsWebCodecsAv1) {
            // Native Canvas AVIF or WebCodecs AV1 available -> dedicated WASM AVIF workers are unnecessary
            this._terminateAvifWorkers();
          } else {
            if (!this.avifCoordinator) {
              this._initAvifTileWorkers();
            }
            this.avifCoordinator?.postMessage({ type: 'warmup-coordinator' });
          }
          if (typeof this.onCapabilitiesChange === 'function') {
            this.onCapabilitiesChange(this.getCapabilities());
          }
          return;
        }
        if (!data || !this.pending.has(data.id)) return;
        const { resolve } = this.pending.get(data.id);
        this.pending.delete(data.id);
        resolve(data);
      });
      this.worker.addEventListener('error', () => {
        // Reject pending jobs so main-thread fallback picks up seamlessly
        for (const [, entry] of this.pending) {
          entry.resolve({ ok: false, fallbackToMain: true });
        }
        this.pending.clear();
        this._terminateAvifWorkers();
        this.worker = null;
      });
    } catch {
      this._terminateAvifWorkers();
      this.worker = null;
    }
  }

  _getMainWebGL() {
    if (this.mainWebGL) return this.mainWebGL;
    try {
      const canvas = document.createElement('canvas');
      this.mainWebGL = new WebGLImageProcessor(canvas);
      return this.mainWebGL;
    } catch {
      return null;
    }
  }

  getCapabilities() {
    return {
      maxTextureSize: this.maxTextureSize,
      supportsNativeAvif: this.supportsNativeAvif,
      supportsWebCodecsAv1: this.supportsWebCodecsAv1,
    };
  }

  warmup() {
    if (this.worker) {
      this.worker.postMessage({
        type: 'warmup',
        skipWasmWarmup: true,
      });
    } else {
      Promise.all([
        supportsNativeCanvasAvif().catch(() => false),
        supportsWebCodecsAv1().catch(() => false),
      ]).then(([nativeAvif, webCodecsAv1]) => {
        this.supportsNativeAvif = Boolean(nativeAvif);
        this.supportsWebCodecsAv1 = Boolean(webCodecsAv1);
        if (!nativeAvif && !webCodecsAv1) {
          warmupAvifEncoder().catch(() => {});
        }
      });
    }
    if (!this.worker || !this.platform.supportsOffscreenWebGL) {
      const webgl = this._getMainWebGL();
      if (webgl && webgl.maxTextureSize) {
        this.maxTextureSize = webgl.maxTextureSize;
      }
      Promise.all([
        supportsNativeCanvasAvif().catch(() => false),
        supportsWebCodecsAv1().catch(() => false),
      ]).then(([native, webCodecs]) => {
        this.supportsNativeAvif = Boolean(native);
        this.supportsWebCodecsAv1 = Boolean(webCodecs);
        if (typeof this.onCapabilitiesChange === 'function') {
          this.onCapabilitiesChange(this.getCapabilities());
        }
      });
    }
  }

  async encodeDeferredAvif({
    pixelBuffer,
    channels = 3,
    width,
    height,
    avifQuality = AVIF_DEFAULT_OPTIONS.quality,
    engineBase = 'worker-webgl-pro',
    stabilizationInfo = null,
    startTs = performance.now(),
  }) {
    const buf =
      pixelBuffer instanceof ArrayBuffer
        ? pixelBuffer
        : pixelBuffer.byteOffset === 0 && pixelBuffer.byteLength === pixelBuffer.buffer.byteLength
        ? pixelBuffer.buffer
        : new Uint8Array(pixelBuffer).buffer;

    if (this.avifCoordinator) {
      const id = this.nextJobId++;
      const res = await new Promise((resolve) => {
        this.avifPending.set(id, { resolve });
        this.avifCoordinator.postMessage(
          {
            id,
            type: 'encode-avif-job',
            pixelBuffer: buf,
            channels,
            width,
            height,
            avifQuality,
            engineBase,
          },
          [buf]
        );
      });
      if (res.ok && res.blob) {
        return {
          blob: res.blob,
          width: res.width,
          height: res.height,
          format: 'avif',
          mimeType: AVIF_MIME_TYPE,
          engine: res.engine,
          stabilizationInfo,
          processTimeMs: Math.round(performance.now() - startTs),
        };
      }
      throw new Error(res.error || 'AVIF エンコードに失敗しました。');
    }

    if (this.worker) {
      const id = this.nextJobId++;
      const res = await new Promise((resolve) => {
        this.pending.set(id, { resolve });
        this.worker.postMessage(
          {
            id,
            type: 'encode-avif',
            rgbaBuffer: buf,
            channels,
            width,
            height,
            avifQuality,
            engine: `${engineBase}+worker-avif`,
          },
          [buf]
        );
      });
      if (res.ok && res.blob) {
        return {
          blob: res.blob,
          width: res.width,
          height: res.height,
          format: 'avif',
          mimeType: AVIF_MIME_TYPE,
          engine: res.engine,
          stabilizationInfo,
          processTimeMs: Math.round(performance.now() - startTs),
        };
      }
      throw new Error(res.error || 'AVIF エンコードに失敗しました。');
    }

    const rgbaPixels = channels === 3 ? unpackRgb24ToRgba(buf) : new Uint8Array(buf);
    const blob = await encodeAvifFromRgba(rgbaPixels, width, height, { quality: avifQuality });
    return {
      blob,
      width,
      height,
      format: 'avif',
      mimeType: AVIF_MIME_TYPE,
      engine: `${engineBase}+wasm-avif`,
      stabilizationInfo,
      processTimeMs: Math.round(performance.now() - startTs),
    };
  }

  async _encodeRgbaToAvif({ rgbaPixels, width, height, avifQuality, engineBase }) {
    const buf =
      rgbaPixels.byteOffset === 0 && rgbaPixels.byteLength === rgbaPixels.buffer.byteLength
        ? rgbaPixels.buffer
        : new Uint8Array(rgbaPixels).buffer;
    return this.encodeDeferredAvif({
      pixelBuffer: buf,
      channels: 4,
      width,
      height,
      avifQuality,
      engineBase,
    });
  }

  async _encodeMainCanvas({
    format,
    webgl,
    canvas,
    ctx2d,
    width,
    height,
    avifQuality,
    jpegQuality,
    engineBase,
    nativeAvif = null,
    webCodecsAv1 = null,
    allowDeferredAvif = false,
    packRgb24 = false,
  }) {
    if (format === 'jpeg') {
      const blob = await canvasToEncodedBlob(canvas, JPEG_MIME_TYPE, jpegQuality);
      if (!webgl && canvas) {
        canvas.width = 1;
        canvas.height = 1;
      }
      return {
        blob,
        width,
        height,
        format: 'jpeg',
        mimeType: JPEG_MIME_TYPE,
        engine: engineBase,
      };
    }

    const canNative =
      nativeAvif !== null ? Boolean(nativeAvif) : await supportsNativeCanvasAvif().catch(() => false);
    if (canNative) {
      const blob = await canvasToEncodedBlob(canvas, AVIF_MIME_TYPE, avifQuality / 100);
      if (blob && blob.type === AVIF_MIME_TYPE && blob.size >= 16) {
        const header = await blob.slice(0, 64).arrayBuffer();
        if (isValidAvifBytes(header)) {
          if (!webgl && canvas) {
            canvas.width = 1;
            canvas.height = 1;
          }
          return {
            blob,
            width,
            height,
            format: 'avif',
            mimeType: AVIF_MIME_TYPE,
            engine: `${engineBase}+native-avif`,
          };
        }
      }
    }

    const canWebCodecs =
      webCodecsAv1 !== null ? Boolean(webCodecsAv1) : await supportsWebCodecsAv1().catch(() => false);
    if (canWebCodecs && canvas && (!webgl || !webgl._lastOutputFlippedY)) {
      const blob = await encodeAvifWithWebCodecs(canvas, width, height, { quality: avifQuality });
      if (blob && blob.size >= 32) {
        if (!webgl) {
          canvas.width = 1;
          canvas.height = 1;
        }
        return {
          blob,
          width,
          height,
          format: 'avif',
          mimeType: AVIF_MIME_TYPE,
          engine: `${engineBase}+webcodecs-av1`,
        };
      }
    }

    let rgbaPixels;
    if (webgl) {
      rgbaPixels = webgl.readRgbaTopDown().data;
      if (!allowDeferredAvif) {
        webgl.releaseWorkingBuffers();
        webgl.canvas.width = 1;
        webgl.canvas.height = 1;
      }
    } else {
      const imageData = ctx2d.getImageData(0, 0, width, height);
      rgbaPixels = new Uint8Array(
        imageData.data.buffer,
        imageData.data.byteOffset,
        imageData.data.byteLength
      );
      canvas.width = 1;
      canvas.height = 1;
    }

    if (allowDeferredAvif && this.avifCoordinator) {
      if (packRgb24) {
        const rgb24 = packRgbaToRgb24(rgbaPixels);
        return {
          needsAvifEncode: true,
          pixelBuffer: rgb24.buffer,
          channels: 3,
          width,
          height,
          avifQuality,
          engineBase,
        };
      }
      return {
        needsAvifEncode: true,
        pixelBuffer: rgbaPixels.buffer,
        channels: 4,
        width,
        height,
        avifQuality,
        engineBase,
      };
    }

    return this._encodeRgbaToAvif({
      rgbaPixels,
      width,
      height,
      avifQuality,
      engineBase,
    });
  }

  /**
   * Whether the Worker supports incremental GPU texture streaming during burst capture.
   */
  canStreamBurst(width = 0, height = 0) {
    if (!this.worker || !this.platform.supportsOffscreenCanvas || !this.platform.supportsOffscreenWebGL) {
      return false;
    }
    if (width > this.maxTextureSize || height > this.maxTextureSize) {
      return false;
    }
    return true;
  }

  /**
   * Stream an already-captured burst frame directly to the GPU worker while the camera waits
   * for the next video frame, overlapping GPU texture upload with burst acquisition.
   */
  streamBurstFrame(burstId, frame) {
    if (!this.worker || !frame || !burstId) return false;
    try {
      this.worker.postMessage({ type: 'stream-burst-frame', burstId, frame }, [frame]);
      return true;
    } catch {
      return false;
    }
  }

  abortStreamBurst(burstId = null) {
    if (!this.worker) return;
    try {
      this.worker.postMessage({ type: 'abort-stream-burst', burstId });
    } catch {
      // ignore
    }
  }

  /**
   * Process captured frame(s) and return encoded AVIF (default) or JPEG Blob + metadata.
   * When `allowDeferredAvif: true` and WASM AVIF fallback runs with a dedicated AVIF coordinator,
   * returns `{ needsAvifEncode: true, pixelBuffer, ... }` right after GPU development so the caller
   * can overlap Stage-1 GPU develop of the next shot with Stage-2 background AVIF encoding.
   */
  async process({
    mode = 'hq',
    frames = [],
    streamBurstId = null,
    aspectRatio = '4:3',
    softwareZoom = 1,
    mirrorX = false,
    exposureEv = 0,
    outputFormat = 'avif',
    outputMegapixels = 'max',
    maxDimension = null,
    stabilizationMode = STABILIZATION_MODES.HIGH,
    colorProfile = COLOR_PROFILES.NATURAL,
    jpegQuality = JPEG_QUALITY,
    avifQuality = AVIF_DEFAULT_OPTIONS.quality,
    allowDeferredAvif = false,
    packRgb24 = false,
  }) {
    const startTs = performance.now();
    const format = resolveOutputFormat(outputFormat);
    const safeStabMode = normalizeStabilizationMode(stabilizationMode);
    const safeColorProfile = normalizeColorProfile(colorProfile);

    if (!frames.length && !streamBurstId) {
      throw new Error('処理するフレームがありません。');
    }

    // Try Web Worker first when OffscreenCanvas is available
    if (this.worker && this.platform.supportsOffscreenCanvas) {
      const id = this.nextJobId++;
      const deferWasmAvif = Boolean(this.avifCoordinator && format === 'avif');
      // Keep bitmaps on main thread when Worker lacks OffscreenCanvas WebGL on single-frame shots;
      // Worker still offloads multi-frame HQ averaging and AVIF WASM encoding.
      if (this.platform.supportsOffscreenWebGL || mode === 'hq') {
        const result = await new Promise((resolve) => {
          this.pending.set(id, { resolve });
          this.worker.postMessage(
            {
              id,
              type: 'process',
              mode,
              frames,
              streamBurstId,
              aspectRatio,
              softwareZoom,
              mirrorX,
              exposureEv,
              outputFormat: format,
              outputMegapixels,
              maxDimension,
              stabilizationMode: safeStabMode,
              colorProfile: safeColorProfile,
              jpegQuality,
              avifQuality,
              deferWasmAvif,
              packRgb24,
            },
            frames
          );
        });

        if (result.ok && result.blob) {
          return {
            blob: result.blob,
            width: result.width,
            height: result.height,
            format: result.format || format,
            mimeType: result.mimeType || (format === 'jpeg' ? JPEG_MIME_TYPE : AVIF_MIME_TYPE),
            engine: result.engine,
            stabilizationInfo: result.stabilizationInfo || null,
            processTimeMs: Math.round(performance.now() - startTs),
          };
        }

        if (result.ok && result.needsAvifEncode && result.pixelBuffer) {
          const deferred = {
            needsAvifEncode: true,
            pixelBuffer: result.pixelBuffer,
            channels: result.channels || 4,
            width: result.width,
            height: result.height,
            avifQuality: result.avifQuality || avifQuality,
            engineBase: result.engineBase || 'worker-webgl-pro',
            stabilizationInfo: result.stabilizationInfo || null,
            startTs,
          };
          if (allowDeferredAvif) {
            return deferred;
          }
          return this.encodeDeferredAvif(deferred);
        }

        if (result.ok && result.needsMainWebGL && result.averagedBitmap) {
          try {
            const out = await this._processOnMainThread({
              mode: 'hq',
              frames: [result.averagedBitmap],
              aspectRatio,
              softwareZoom: 1, // Already cropped, aligned & mirrored in Worker
              mirrorX: false,
              exposureEv,
              outputFormat: format,
              outputMegapixels,
              maxDimension,
              stabilizationMode: safeStabMode,
              colorProfile: result.colorProfile || safeColorProfile,
              sceneStats: result.sceneStats || null,
              preMergedCoverage:
                typeof result.preMergedCoverage === 'number' ? result.preMergedCoverage : -1.0,
              jpegQuality,
              avifQuality,
              preCropped: true,
              enginePrefix: result.engine,
              allowDeferredAvif,
              packRgb24,
            });
            if (out.needsAvifEncode) {
              return {
                ...out,
                stabilizationInfo: result.stabilizationInfo || out.stabilizationInfo || null,
                startTs,
              };
            }
            return {
              ...out,
              stabilizationInfo: result.stabilizationInfo || out.stabilizationInfo || null,
              processTimeMs: Math.round(performance.now() - startTs),
            };
          } finally {
            try {
              result.averagedBitmap.close();
            } catch {
              // ignore
            }
          }
        }
      }
    }

    // Main-thread WebGL (or Canvas2D) fallback
    try {
      const out = await this._processOnMainThread({
        mode,
        frames,
        aspectRatio,
        softwareZoom,
        mirrorX,
        exposureEv,
        outputFormat: format,
        outputMegapixels,
        maxDimension,
        stabilizationMode: safeStabMode,
        colorProfile: safeColorProfile,
        jpegQuality,
        avifQuality,
        preCropped: false,
        allowDeferredAvif,
        packRgb24,
      });
      if (out.needsAvifEncode) {
        return {
          ...out,
          startTs,
        };
      }
      return {
        ...out,
        processTimeMs: Math.round(performance.now() - startTs),
      };
    } finally {
      for (const frame of frames) {
        try {
          frame.close();
        } catch {
          // ignore
        }
      }
    }
  }

  async _processOnMainThread({
    mode = 'hq',
    frames,
    aspectRatio,
    softwareZoom,
    mirrorX,
    exposureEv,
    outputFormat = 'avif',
    outputMegapixels = 'max',
    maxDimension = null,
    stabilizationMode = STABILIZATION_MODES.HIGH,
    colorProfile = COLOR_PROFILES.NATURAL,
    sceneStats = null,
    preMergedCoverage = -1.0,
    jpegQuality = JPEG_QUALITY,
    avifQuality = AVIF_DEFAULT_OPTIONS.quality,
    preCropped,
    enginePrefix,
    allowDeferredAvif = false,
    packRgb24 = false,
  }) {
    const safeStabMode = normalizeStabilizationMode(stabilizationMode);
    const safeColorProfile = normalizeColorProfile(colorProfile);
    const srcW = frames[0].width;
    const srcH = frames[0].height;
    const format = resolveOutputFormat(outputFormat);
    const webgl = this._getMainWebGL();
    const [nativeAvif, webCodecsAv1] =
      format === 'avif'
        ? await Promise.all([
            supportsNativeCanvasAvif().catch(() => false),
            supportsWebCodecsAv1().catch(() => false),
          ])
        : [false, false];
    const texLimit = webgl ? webgl.maxTextureSize : 4096;
    const encoderMax = getEncoderMaxDimension({
      outputFormat: format,
      maxTextureSize: texLimit,
      supportsNativeAvif: nativeAvif,
      aspectRatio,
    });
    const mpDim = computeMaxDimensionForMegapixels({
      outputMegapixels,
      aspectRatio,
      outputFormat: format,
      maxTextureSize: texLimit,
      supportsNativeAvif: nativeAvif,
    });
    const maxDim =
      typeof maxDimension === 'number' && Number.isFinite(maxDimension) && maxDimension >= 320
        ? Math.max(320, Math.min(encoderMax, Math.round(maxDimension)))
        : mpDim;

    let workingFrames = frames;
    let alignmentPlan = null;
    let stabilizationInfo = null;
    let gpuSession = null;

    try {
      if (!preCropped && webgl && srcW <= webgl.maxTextureSize && srcH <= webgl.maxTextureSize) {
        try {
          const sessionFrames = mode === 'hq' ? frames : [frames[0]];
          gpuSession = webgl.createFrameTextureSession(sessionFrames);
        } catch {
          gpuSession = null;
        }
      }

      if (!preCropped) {
        alignmentPlan = alignBitmapBurst({
          frames,
          stabilizationMode: safeStabMode,
          colorProfile: safeColorProfile,
          createCanvas: (w, h) => {
            const c = document.createElement('canvas');
            c.width = w;
            c.height = h;
            return c;
          },
          maxFrames: mode === 'hq' ? 4 : 1,
          gpuSession,
        });
        workingFrames = alignmentPlan.selectedIndices.map((idx) => frames[idx]);
        const adoptedSet = new Set(alignmentPlan.selectedIndices);
        for (let i = 0; i < frames.length; i++) {
          if (!adoptedSet.has(i)) {
            try {
              frames[i]?.close?.();
            } catch {
              // ignore
            }
          }
        }
        if (mode === 'hq' && frames.length > 1) {
          stabilizationInfo = summarizeAlignmentPlan(alignmentPlan, frames.length, safeStabMode);
        }
      }

      const mergedEstimate =
        preMergedCoverage > 0.15 ? Math.max(2, Math.round(1 + preMergedCoverage * 3)) : workingFrames.length;
      const developProfile =
        alignmentPlan?.developProfile ||
        computeProDevelopProfile(alignmentPlan?.sceneStats || sceneStats || null, {
          frameCount: preMergedCoverage > 0 ? 4 : workingFrames.length,
          mergedCount: mergedEstimate,
          stabilizationMode: safeStabMode,
          colorProfile: safeColorProfile,
        });

      if (webgl) {
        const baseCrop = preCropped
          ? {
              sx: 0,
              sy: 0,
              sw: srcW,
              sh: srcH,
              outWidth: srcW,
              outHeight: srcH,
            }
          : computeAspectCrop(
              srcW,
              srcH,
              aspectRatio,
              softwareZoom,
              maxDim
            );
        const crop = preCropped
          ? baseCrop
          : applyStabilizedInsetToCrop(baseCrop, alignmentPlan?.safeCrop);

        let gpuSources = workingFrames;
        let cropNorm = {
          x: crop.sx / srcW,
          y: crop.sy / srcH,
          w: crop.sw / srcW,
          h: crop.sh / srcH,
        };
        let applyMirrorInShader = mirrorX;
        let frameAlignments = alignmentPlan?.entries || null;
        let preUploadedTextures = null;
        const tempCanvases = [];

        if (srcW > webgl.maxTextureSize || srcH > webgl.maxTextureSize) {
          gpuSession?.dispose?.();
          gpuSession = null;
          gpuSources = workingFrames.map((frame, idx) => {
            const c = document.createElement('canvas');
            c.width = crop.outWidth;
            c.height = crop.outHeight;
            const ctx = c.getContext('2d');
            drawAlignedFrameToCanvas(
              ctx,
              frame,
              crop,
              mirrorX,
              alignmentPlan?.entries?.[idx] || null,
              crop.outWidth,
              crop.outHeight
            );
            tempCanvases.push(c);
            return c;
          });
          cropNorm = { x: 0, y: 0, w: 1, h: 1 };
          applyMirrorInShader = false;
          if (frameAlignments) {
            frameAlignments = frameAlignments.map((entry) => ({
              ...entry,
              uvMatrix: { mat: [1, 0, 0, 1], shift: [0, 0] },
            }));
          }
        } else if (gpuSession) {
          const selected = alignmentPlan ? alignmentPlan.selectedIndices : [0];
          const taken = gpuSession.takeSelectedTextures(selected);
          if (taken.length === gpuSources.length) {
            preUploadedTextures = taken;
          }
        }

        const flipOutputY = format === 'avif' && !nativeAvif && !webCodecsAv1;
        if (mode === 'hq') {
          webgl.processHQ(gpuSources, {
            outWidth: crop.outWidth,
            outHeight: crop.outHeight,
            cropNorm,
            mirrorX: applyMirrorInShader,
            exposureEv,
            frameAlignments,
            developProfile,
            preMergedCoverage,
            flipOutputY,
            preUploadedTextures,
          });
        } else {
          webgl.processStandard(gpuSources[0], {
            outWidth: crop.outWidth,
            outHeight: crop.outHeight,
            cropNorm,
            mirrorX: applyMirrorInShader,
            exposureEv,
            developProfile,
            flipOutputY,
            preUploadedTextures,
          });
        }

        for (const frame of frames) {
          try {
            frame?.close?.();
          } catch {
            // ignore
          }
        }
        for (const tc of tempCanvases) {
          tc.width = 1;
          tc.height = 1;
        }

        const encoded = await this._encodeMainCanvas({
          format,
          webgl,
          canvas: webgl.canvas,
          width: crop.outWidth,
          height: crop.outHeight,
          avifQuality,
          jpegQuality,
          engineBase: enginePrefix || 'main-WebGL-pro',
          nativeAvif,
          webCodecsAv1,
          allowDeferredAvif,
          packRgb24,
        });

        return {
          ...encoded,
          stabilizationInfo,
        };
      }
    } finally {
      gpuSession?.dispose?.();
    }

    // Ultimate Canvas2D fallback if WebGL is completely unavailable
    const crop = computeAspectCrop(srcW, srcH, aspectRatio, softwareZoom, maxDim);
    const refBmp = workingFrames[0] || frames[0];
    const canvas = document.createElement('canvas');
    canvas.width = crop.outWidth;
    canvas.height = crop.outHeight;
    const ctx = canvas.getContext('2d');
    if (mirrorX) {
      ctx.translate(crop.outWidth, 0);
      ctx.scale(-1, 1);
    }
    ctx.filter =
      mode === 'hq'
        ? 'contrast(1.06) saturate(1.06) brightness(1.04)'
        : 'contrast(1.05)';
    ctx.drawImage(
      refBmp,
      crop.sx,
      crop.sy,
      crop.sw,
      crop.sh,
      0,
      0,
      crop.outWidth,
      crop.outHeight
    );
    for (const frame of frames) {
      try {
        frame?.close?.();
      } catch {
        // ignore
      }
    }
    const encoded = await this._encodeMainCanvas({
      format,
      canvas,
      ctx2d: ctx,
      width: crop.outWidth,
      height: crop.outHeight,
      avifQuality,
      jpegQuality,
      engineBase: 'canvas2d-fallback',
      nativeAvif,
      webCodecsAv1,
      allowDeferredAvif,
      packRgb24,
    });
    return {
      ...encoded,
      stabilizationInfo,
    };
  }

  dispose() {
    this._terminateAvifWorkers();
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    if (this.mainWebGL) {
      this.mainWebGL.dispose();
      this.mainWebGL = null;
    }
  }
}
