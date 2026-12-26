import type { FaceLandmarkProducerV1 } from '../../domain/face-landmark-evidence.ts'
import type { FaceBoxXYXY } from '../../domain/face-landmarks.ts'

/**
 * W70. Runs the 5-point landmark regressor on crops of PNG frames and returns the RAW 40-byte tensors. It decides nothing about
 * faces: the domain decodes, checks plausibility and builds the protected zone from the bytes, so an adapter that disagrees with the
 * policy cannot publish a landmark. A crop it cannot take is reported as an error entry, never skipped.
 *
 * The frames are files in one directory (like the W67 pixel oracle): the caller names them and the adapter re-hashes them.
 */
export type FaceLandmarkCropRequest = Readonly<{
  id: string
  frameId: string
  /** The detector box, normalized to the frame, exactly as the detector evidence carries it. */
  boxXYXY: FaceBoxXYXY
}>

export type FaceLandmarkRegressionFrame = Readonly<{
  id: string
  /** SHA-256 of the PNG bytes the adapter actually read. */
  sha256: string
  status: 'ok' | 'error'
  reason: string | null
  width: number | null
  height: number | null
}>

export type FaceLandmarkRegressionCrop = Readonly<
  | { id: string; status: 'ok'; reason: null; cropRect: readonly [number, number, number, number]; rawOutput: Uint8Array; rawOutputSha256: string }
  | { id: string; status: 'error'; reason: string; cropRect: null; rawOutput: null; rawOutputSha256: null }
>

export type FaceLandmarkRegressionAnalysis = Readonly<{
  producer: FaceLandmarkProducerV1
  frames: readonly FaceLandmarkRegressionFrame[]
  crops: readonly FaceLandmarkRegressionCrop[]
}>

export interface FaceLandmarkRegressor {
  regress(request: Readonly<{
    framesDirectory: string
    frames: readonly Readonly<{ id: string; file: string }>[]
    crops: readonly FaceLandmarkCropRequest[]
    signal?: AbortSignal
  }>): Promise<FaceLandmarkRegressionAnalysis>
}
