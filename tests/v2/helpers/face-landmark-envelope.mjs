import { createHash } from 'node:crypto'

// Under tsx a static named import of a TypeScript module is not visible to Node, so these are dynamic.
const { createFaceLandmarkEnvelopeV1 } = await import('../../../src/v2/domain/face-landmark-evidence.ts')
const { FACE_LANDMARK_MODEL, FACE_LANDMARK_POLICY_SHA256 } = await import('../../../src/v2/domain/face-landmarks.ts')

/**
 * W70 fixtures of the landmark envelope. The points are SYNTHETIC frontal-face points in the crop's normalized space
 * (eye, eye, nose, mouth corner, mouth corner): they test the invariants of the code, not the accuracy of any model.
 */
export const FRONTAL_POINTS = Object.freeze([[0.30, 0.35], [0.70, 0.35], [0.50, 0.55], [0.35, 0.78], [0.65, 0.78]])

/** The 40 raw bytes of a model output: ten little-endian float32. */
export function tensorBytes(points = FRONTAL_POINTS) {
  const buffer = Buffer.alloc(40)
  points.flat().forEach((value, index) => buffer.writeFloatLE(value, index * 4))
  return buffer
}
export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

/** A producer that is NOT in the product's (empty) accepted list: tests pass it as `acceptedProducers` on purpose. */
export function landmarkProducer(overrides = {}) {
  return {
    name: 'openvino-landmarks-regression-retail-0009', platform: 'win32',
    pythonVersion: '3.14.0', openvinoVersion: '2026.4.0', opencvVersion: '4.13.0', numpyVersion: '2.5.1',
    pythonExecutableSha256: 'c'.repeat(64), bridgeSha256: 'd'.repeat(64),
    modelXmlSha256: FACE_LANDMARK_MODEL.xmlSha256, modelBinSha256: FACE_LANDMARK_MODEL.binSha256, ...overrides,
  }
}

export function observedFace(boxXYXY, points = FRONTAL_POINTS) {
  const bytes = tensorBytes(points)
  return { boxXYXY: [...boxXYXY], status: 'observed', refusal: null, rawOutputBase64: bytes.toString('base64'), rawOutputSha256: sha256(bytes) }
}
export const refusedFace = (boxXYXY, refusal = 'REGRESSOR_ERROR') => ({ boxXYXY: [...boxXYXY], status: 'refused', refusal, rawOutputBase64: null, rawOutputSha256: null })

/**
 * Sealed landmark envelope input for ONE trusted window of a collected detector stream: every observed sample of that window,
 * one landmark entry per detected box. `faceFor(box, sample)` may return a custom face entry (refused, other points, ...).
 */
export function landmarkEnvelopeInput(faceStream, { windowIndex = 0, faceFor = (box) => observedFace(box), producer = landmarkProducer(), workspaceId = 'workspace-1', overrides = {} } = {}) {
  const window = faceStream.trustedWindows[windowIndex]
  const samples = faceStream.samples
    .filter((sample) => sample.status === 'observed' && sample.envelopeHash === window.envelopeHash)
    .map((sample) => ({ sourceFrame: sample.sourceFrame, imageSha256: sample.imageSha256, faces: sample.detections.map((detection) => faceFor(detection.boxXYXY, sample)) }))
  return {
    workspaceId, sourceArtifactId: faceStream.sourceArtifactId, sourceSha256: faceStream.sourceSha256,
    faceEnvelopeHash: window.envelopeHash, window: { startSourceFrame: window.startSourceFrame, endSourceFrame: window.endSourceFrame },
    policySha256: FACE_LANDMARK_POLICY_SHA256, producer, samples, ...overrides,
  }
}
export const sealedLandmarkEnvelope = (faceStream, options) => createFaceLandmarkEnvelopeV1(landmarkEnvelopeInput(faceStream, options))
/** What a consumer expects when it injects the test producer as accepted. */
export const landmarkExpectation = (overrides = {}) => ({ workspaceId: 'workspace-1', acceptedProducers: [landmarkProducer()], ...overrides })
