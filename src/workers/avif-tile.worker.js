import {
  AVIF_DEFAULT_OPTIONS,
  AVIF_MIME_TYPE,
  encodeAvifBytesFromRgba,
  encodeAvifFromRgba,
  getCompiledWasmModule,
  isValidAvifBytes,
  primeCompiledWasmModule,
  resolveAdaptiveAvifOptions,
  warmupAvifEncoder,
} from '../processing/avif-encoder.js';
import {
  extractAvifGridTile,
  muxAvifGrid,
  planAvifGrid,
  unpackRgb24ToRgba,
} from '../processing/avif-grid-muxer.js';

const tilePorts = [];
const pendingTileJobs = new Map();
let nextTileJobId = 1;
let sharedCompiledWasm = null;

function broadcastWasmWarmupToTilePorts(wasmModule) {
  if (!wasmModule) return;
  for (const entry of tilePorts) {
    try {
      entry.port.postMessage({ type: 'warmup', wasmModule });
    } catch {
      // ignore closed port
    }
  }
}

function attachTilePort(port, portId) {
  const entry = { portId: portId ?? tilePorts.length + 1, port };
  port.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || data.type !== 'tile-result') return;
    const pending = pendingTileJobs.get(data.jobId);
    if (!pending) return;
    pendingTileJobs.delete(data.jobId);
    if (data.ok && data.avifBuffer) {
      pending.resolve(new Uint8Array(data.avifBuffer));
    } else {
      pending.reject(new Error(data.error || 'Auxiliary AVIF tile encode failed'));
    }
  });
  port.start();
  tilePorts.push(entry);
  if (sharedCompiledWasm) {
    try {
      port.postMessage({ type: 'warmup', wasmModule: sharedCompiledWasm });
    } catch {
      // ignore
    }
  }
}

function detachTilePort(portId) {
  const idx = tilePorts.findIndex((e) => e.portId === portId);
  if (idx >= 0) {
    const [removed] = tilePorts.splice(idx, 1);
    try {
      removed.port.close();
    } catch {
      // ignore
    }
  }
  for (const [jobId, pending] of pendingTileJobs) {
    if (pending.portId === portId) {
      pendingTileJobs.delete(jobId);
      pending.reject(new Error('Auxiliary AVIF tile worker crashed'));
    }
  }
}

function dispatchTileEncode(portEntry, tile, options) {
  return new Promise((resolve, reject) => {
    const jobId = nextTileJobId++;
    pendingTileJobs.set(jobId, { resolve, reject, portId: portEntry.portId });
    try {
      portEntry.port.postMessage(
        {
          type: 'encode-tile',
          jobId,
          tileIndex: tile.index,
          rgbaBuffer: tile.rgba.buffer,
          width: tile.width,
          height: tile.height,
          options,
        },
        [tile.rgba.buffer]
      );
    } catch (err) {
      pendingTileJobs.delete(jobId);
      reject(err);
    }
  });
}

function yieldMacrotask() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function encodeAvifParallelOrSingle(pixelInput, width, height, avifQuality, channels = 4) {
  const pixelView =
    pixelInput instanceof Uint8Array
      ? pixelInput
      : pixelInput instanceof ArrayBuffer
      ? new Uint8Array(pixelInput)
      : new Uint8Array(pixelInput.buffer, pixelInput.byteOffset, pixelInput.byteLength);
  const coordinatorParticipates = tilePorts.length < 4;
  const totalWorkers = coordinatorParticipates ? 1 + tilePorts.length : tilePorts.length;
  const grid = planAvifGrid(width, height, totalWorkers, { workStealing: true });
  const totalTiles = grid.cols * grid.rows;

  if (totalTiles > 1 && tilePorts.length >= 1) {
    try {
      const fullOpts = resolveAdaptiveAvifOptions(width, height, { quality: avifQuality });
      const tileAvifs = new Array(totalTiles);
      const activePorts = tilePorts.slice();
      let nextTileIdx = 0;
      let aborted = false;

      const claimNextTile = () => {
        if (aborted || nextTileIdx >= totalTiles) return null;
        const idx = nextTileIdx++;
        const row = Math.floor(idx / grid.cols);
        const col = idx % grid.cols;
        return extractAvifGridTile(pixelView, width, height, grid, col, row, channels);
      };

      // Each auxiliary worker pulls tiles dynamically (work-stealing) so fast P-cores naturally
      // encode more tiles than slower E-cores, eliminating big.LITTLE tail latency.
      const auxLoops = activePorts.map(async (portEntry) => {
        while (!aborted) {
          const tile = claimNextTile();
          if (!tile) break;
          const encoded = await dispatchTileEncode(portEntry, tile, fullOpts);
          tileAvifs[tile.index] = encoded;
        }
      });

      // On 2-3 core devices, coordinator also encodes tiles (yielding between tiles);
      // on 4+ core devices, dedicated auxiliary workers saturate all cores while coordinator
      // stays 100% non-blocking for immediate (<1ms) work-stealing dispatch.
      const loops = [...auxLoops];
      if (coordinatorParticipates) {
        loops.push(
          (async () => {
            while (!aborted && nextTileIdx < totalTiles) {
              const tile = claimNextTile();
              if (!tile) break;
              tileAvifs[tile.index] = await encodeAvifBytesFromRgba(
                tile.rgba,
                tile.width,
                tile.height,
                fullOpts
              );
              if (nextTileIdx < totalTiles) {
                await yieldMacrotask();
              }
            }
          })()
        );
      }

      try {
        await Promise.all(loops);
      } catch (err) {
        aborted = true;
        throw err;
      }

      const muxed = muxAvifGrid({
        outputWidth: width,
        outputHeight: height,
        tileWidth: grid.tileWidth,
        tileHeight: grid.tileHeight,
        cols: grid.cols,
        rows: grid.rows,
        tileAvifs,
      });

      if (muxed && isValidAvifBytes(muxed)) {
        return {
          blob: new Blob([muxed], { type: AVIF_MIME_TYPE }),
          parallelTiles: totalTiles,
        };
      }
    } catch {
      // Fall back cleanly to single-worker AVIF encoding
    }
  }

  const rgbaView = channels === 3 ? unpackRgb24ToRgba(pixelView) : pixelView;
  const blob = await encodeAvifFromRgba(rgbaView, width, height, { quality: avifQuality });
  return { blob, parallelTiles: 1 };
}

async function handleMessage(msg, reply) {
  if (!msg) return;

  if (msg.type === 'attach-tile-port' && msg.port) {
    attachTilePort(msg.port, msg.portId);
    return;
  }

  if (msg.type === 'detach-tile-port') {
    detachTilePort(msg.portId);
    return;
  }

  if (msg.type === 'warmup-coordinator') {
    getCompiledWasmModule()
      .then((mod) => {
        sharedCompiledWasm = mod;
        broadcastWasmWarmupToTilePorts(mod);
        return warmupAvifEncoder({ forceWasm: true, wasmModule: mod });
      })
      .catch(() => {});
    return;
  }

  if (msg.type === 'warmup') {
    if (msg.wasmModule) {
      primeCompiledWasmModule(msg.wasmModule);
    }
    warmupAvifEncoder({ forceWasm: true }).catch(() => {});
    return;
  }

  if (msg.type === 'encode-avif-job') {
    const {
      id,
      pixelBuffer,
      channels = 4,
      width,
      height,
      avifQuality = AVIF_DEFAULT_OPTIONS.quality,
      engineBase = 'worker-webgl-pro',
    } = msg;
    try {
      const { blob, parallelTiles } = await encodeAvifParallelOrSingle(
        pixelBuffer,
        width,
        height,
        avifQuality,
        channels
      );
      reply({
        id,
        ok: true,
        blob,
        width,
        height,
        format: 'avif',
        mimeType: AVIF_MIME_TYPE,
        engine:
          parallelTiles > 1
            ? `${engineBase}+wasm-avif-grid${parallelTiles}`
            : `${engineBase}+wasm-avif`,
      });
    } catch (err) {
      reply({
        id,
        ok: false,
        error: err?.message || String(err),
      });
    }
    return;
  }

  if (msg.type === 'encode-tile') {
    const { jobId, tileIndex, rgbaBuffer, width, height, options } = msg;
    try {
      const encoded = await encodeAvifBytesFromRgba(rgbaBuffer, width, height, options);
      reply(
        {
          type: 'tile-result',
          jobId,
          tileIndex,
          ok: true,
          avifBuffer: encoded.buffer,
        },
        [encoded.buffer]
      );
    } catch (err) {
      reply({
        type: 'tile-result',
        jobId,
        tileIndex,
        ok: false,
        error: err?.message || String(err),
      });
    }
  }
}

self.addEventListener('message', (event) => {
  const msg = event.data;
  if (!msg) return;

  if (msg.type === 'attach-port' && msg.port) {
    const port = msg.port;
    port.addEventListener('message', (portEvent) => {
      handleMessage(portEvent.data, (data, transfer) => port.postMessage(data, transfer || []));
    });
    port.start();
    if (msg.wasmModule) {
      primeCompiledWasmModule(msg.wasmModule);
      warmupAvifEncoder({ forceWasm: true }).catch(() => {});
    }
    return;
  }

  handleMessage(msg, (data, transfer) => self.postMessage(data, transfer || []));
});
