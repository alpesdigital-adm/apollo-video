import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'

import type {
  FaceLandmarkRegressionAnalysis, FaceLandmarkRegressionCrop, FaceLandmarkRegressionFrame, FaceLandmarkRegressor,
} from '../../application/ports/face-landmark-regressor.ts'
import { DomainError } from '../../domain/errors.ts'
import type { FaceLandmarkProducerV1 } from '../../domain/face-landmark-evidence.ts'
import { FACE_LANDMARK_MODEL } from '../../domain/face-landmarks.ts'

/**
 * Node side of the W70 landmark regressor: one bounded child process per batch (no shell, no network), the bridge and the interpreter
 * hashed before the run and again by the bridge itself. The response is distrusted: it must name this protocol, these bridge and
 * interpreter bytes and the pinned model digests, and every tensor must be exactly 40 bytes whose SHA-256 the bridge also reported.
 * Nothing about what the tensor means is decided here (see `face-landmarks.ts`).
 */
export const FACE_LANDMARK_PROTOCOL = 'apollo-face-landmarks/v1' as const
export const FACE_LANDMARK_MAX_FRAMES_PER_BATCH = 120
export const FACE_LANDMARK_MAX_CROPS_PER_BATCH = 400
const MAX_RESPONSE_BYTES = 4_000_000
const MAX_STDERR_BYTES = 64_000
const SHA = /^[a-f0-9]{64}$/
const FRAME_FILE = /^[A-Za-z0-9._-]{1,76}\.png$/

export type OpenvinoLandmarks0009Config = Readonly<{
  pythonExecutable: string
  pythonExecutableSha256: string
  /** Private package root(s) holding openvino, opencv and numpy (PYTHONPATH of the child, separated by the platform delimiter). */
  pythonModulePath: string
  /** Directory holding landmarks-regression-retail-0009.xml/.bin. */
  modelDirectory: string
  bridgePath: string
  bridgeSha256: string
  timeoutMs?: number
}>

async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}
const denied = (code: string): never => { throw new DomainError('RENDER_OUTPUT_INVALID', `Landmark regressor refused: ${code}`) }

type BridgeCrop = Readonly<{
  id: string; status: 'ok' | 'error'; reason: string | null
  cropRect?: readonly number[]; rawOutputBase64?: string; rawOutputSha256?: string
}>

export class OpenvinoLandmarks0009Regressor implements FaceLandmarkRegressor {
  private readonly config: OpenvinoLandmarks0009Config

  constructor(config: OpenvinoLandmarks0009Config) {
    for (const path of [config.pythonExecutable, ...String(config.pythonModulePath).split(delimiter), config.modelDirectory, config.bridgePath]) {
      if (typeof path !== 'string' || !isAbsolute(path)) throw new DomainError('PERSISTENCE_NOT_CONFIGURED', 'Landmark regressor paths must be absolute')
    }
    if (!SHA.test(config.pythonExecutableSha256) || !SHA.test(config.bridgeSha256)) throw new DomainError('PERSISTENCE_NOT_CONFIGURED', 'Landmark regressor hashes are invalid')
    this.config = Object.freeze({ ...config })
  }

  async regress(request: Parameters<FaceLandmarkRegressor['regress']>[0]): Promise<FaceLandmarkRegressionAnalysis> {
    const { framesDirectory, frames, crops, signal } = request
    if (!isAbsolute(framesDirectory) || frames.length < 1 || frames.length > FACE_LANDMARK_MAX_FRAMES_PER_BATCH ||
        crops.length < 1 || crops.length > FACE_LANDMARK_MAX_CROPS_PER_BATCH) denied('REQUEST_INVALID')
    for (const frame of frames) if (!FRAME_FILE.test(frame.file) || frame.id.length < 1 || frame.id.length > 80) denied('FRAME_ENTRY_INVALID')
    if (signal?.aborted) denied('CANCELLED')
    const [python, bridge] = await Promise.all([hashFile(this.config.pythonExecutable), hashFile(this.config.bridgePath)])
    if (python !== this.config.pythonExecutableSha256 || bridge !== this.config.bridgeSha256) denied('RUNTIME_HASH_MISMATCH')
    const hashes = await Promise.all(frames.map((frame) => hashFile(join(framesDirectory, frame.file))))
    const payload = JSON.stringify({
      protocol: FACE_LANDMARK_PROTOCOL, framesDirectory,
      frames: frames.map((frame, index) => ({ id: frame.id, file: frame.file, sha256: hashes[index] })),
      crops: crops.map((crop) => ({ id: crop.id, frameId: crop.frameId, boxXYXY: [...crop.boxXYXY] })),
    })
    const child = spawn(this.config.pythonExecutable, [this.config.bridgePath, this.config.modelDirectory, this.config.bridgeSha256, this.config.pythonExecutableSha256], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONPATH: this.config.pythonModulePath, PYTHONDONTWRITEBYTECODE: '1', PYTHONNOUSERSITE: '1' },
    })
    let failure: string | undefined
    const chunks: Buffer[] = [], stderrChunks: Buffer[] = []
    let outputBytes = 0, errorBytes = 0
    const stop = (reason: string) => { failure ??= reason; if (child.pid !== undefined) child.kill('SIGKILL') }
    const closed = new Promise<number | null>((resolve) => { child.once('error', () => { failure ??= 'PROCESS_ERROR' }); child.once('close', resolve) })
    child.stdout.on('data', (chunk: Buffer) => { outputBytes += chunk.byteLength; if (outputBytes > MAX_RESPONSE_BYTES) stop('RESPONSE_TOO_LARGE'); else chunks.push(chunk) })
    child.stderr.on('data', (chunk: Buffer) => { errorBytes += chunk.byteLength; if (errorBytes > MAX_STDERR_BYTES) stop('STDERR_TOO_LARGE'); else stderrChunks.push(chunk) })
    child.stdin.on('error', () => { /* an early bridge exit is reported by its close status */ })
    const cancel = () => stop('CANCELLED')
    signal?.addEventListener('abort', cancel, { once: true })
    const timeout = setTimeout(() => stop('TIMEOUT'), this.config.timeoutMs ?? 180_000)
    child.stdin.end(payload)
    let exitCode: number | null
    try { exitCode = await closed } finally { clearTimeout(timeout); signal?.removeEventListener('abort', cancel) }
    if (failure) denied(failure)
    if (exitCode !== 0) {
      let code = 'BRIDGE_EXIT_NONZERO'
      try { const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { error?: unknown }; if (typeof parsed.error === 'string' && /^[A-Z][A-Z0-9_]{2,63}$/.test(parsed.error)) code = `BRIDGE_${parsed.error}` } catch { /* keep the generic code */ }
      if (code === 'BRIDGE_EXIT_NONZERO') code = `${code}:${Buffer.concat(stderrChunks).toString('utf8').trim().split(/\r?\n/).at(-1)?.trim().slice(0, 160) ?? ''}`
      denied(code)
    }
    let response: Record<string, unknown>
    try { response = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> } catch { return denied('RESPONSE_INVALID_JSON') }
    if (response.protocol !== FACE_LANDMARK_PROTOCOL || response.bridgeSha256 !== bridge || response.pythonSha256 !== python) denied('RESPONSE_IDENTITY_MISMATCH')
    const model = response.model as { xmlSha256?: string; binSha256?: string } | undefined
    if (model?.xmlSha256 !== FACE_LANDMARK_MODEL.xmlSha256 || model?.binSha256 !== FACE_LANDMARK_MODEL.binSha256) denied('RESPONSE_MODEL_MISMATCH')
    const bridgeFrames = response.frames as readonly Record<string, unknown>[]
    if (!Array.isArray(bridgeFrames) || bridgeFrames.length !== frames.length) denied('RESPONSE_FRAME_COUNT_MISMATCH')
    const frameResults = bridgeFrames.map((frame, index): FaceLandmarkRegressionFrame => {
      if (frame.id !== frames[index]!.id || frame.sha256 !== hashes[index]) denied('RESPONSE_FRAME_MISMATCH')
      return Object.freeze({
        id: String(frame.id), sha256: String(frame.sha256), status: frame.status === 'ok' ? 'ok' as const : 'error' as const,
        reason: typeof frame.reason === 'string' ? frame.reason : null,
        width: typeof frame.width === 'number' ? frame.width : null, height: typeof frame.height === 'number' ? frame.height : null,
      })
    })
    const bridgeCrops = response.crops as readonly BridgeCrop[]
    if (!Array.isArray(bridgeCrops) || bridgeCrops.length !== crops.length) denied('RESPONSE_CROP_COUNT_MISMATCH')
    const cropResults = bridgeCrops.map((crop, index): FaceLandmarkRegressionCrop => {
      if (crop.id !== crops[index]!.id) denied('RESPONSE_CROP_MISMATCH')
      if (crop.status !== 'ok') {
        return Object.freeze({ id: crop.id, status: 'error' as const, reason: typeof crop.reason === 'string' ? crop.reason : 'CROP_ERROR', cropRect: null, rawOutput: null, rawOutputSha256: null })
      }
      const raw = new Uint8Array(Buffer.from(crop.rawOutputBase64 ?? '', 'base64'))
      if (raw.byteLength !== FACE_LANDMARK_MODEL.outputBytes || createHash('sha256').update(raw).digest('hex') !== crop.rawOutputSha256) denied('RESPONSE_TENSOR_HASH_MISMATCH')
      const rect = crop.cropRect
      if (!Array.isArray(rect) || rect.length !== 4 || !rect.every((value) => Number.isSafeInteger(value))) denied('RESPONSE_CROP_RECT_INVALID')
      return Object.freeze({ id: crop.id, status: 'ok' as const, reason: null,
        cropRect: Object.freeze(rect as [number, number, number, number]), rawOutput: raw, rawOutputSha256: crop.rawOutputSha256! })
    })
    const runtime = (response.runtime ?? {}) as Record<string, string>
    const platform = runtime.platform === 'win32' || runtime.platform === 'linux' ? runtime.platform : null
    if (platform === null) return denied('RESPONSE_PLATFORM_UNSUPPORTED')
    const producer: FaceLandmarkProducerV1 = Object.freeze({
      name: 'openvino-landmarks-regression-retail-0009' as const,
      platform,
      pythonVersion: String(runtime.pythonVersion), openvinoVersion: String(runtime.openvinoVersion),
      opencvVersion: String(runtime.opencvVersion), numpyVersion: String(runtime.numpyVersion),
      pythonExecutableSha256: python, bridgeSha256: bridge,
      modelXmlSha256: FACE_LANDMARK_MODEL.xmlSha256, modelBinSha256: FACE_LANDMARK_MODEL.binSha256,
    })
    return Object.freeze({ producer, frames: Object.freeze(frameResults), crops: Object.freeze(cropResults) })
  }
}
