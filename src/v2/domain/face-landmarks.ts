import { calculateCanonicalHash } from './canonical-hash.ts'

/**
 * W70. Where the eyes, nose and mouth are inside a detected face box, as a PROTECTED ZONE a caption must not touch.
 *
 * The face box alone cannot tell a caption over the chin from a caption over the eyes, so a large face leaves no band outside the
 * box. A 5-point landmark regressor (OMZ landmarks-regression-retail-0009, Apache-2.0) run on the crop of the V9 box gives the
 * points; this module is the pure part: the policy that fixes every number, the decoder of the raw tensor (never trusted as
 * floats until checked), the plausibility test, and the zone.
 *
 * Nothing here is a statement that a face is safe (`faceSafety` stays `unknown`) and nothing here was measured against human
 * ground truth: every number is a design prior (`parameterBasis`), declared as such, and changing one is a new policy id.
 */
export const FACE_LANDMARK_POLICY_ID = 'w70-face-landmark-zones/v1' as const

export const FACE_LANDMARK_MODEL = Object.freeze({
  id: 'omz-landmarks-regression-retail-0009' as const,
  inputWidth: 48, inputHeight: 48,
  colorOrder: 'bgr' as const, tensorLayout: 'nchw' as const, tensorType: 'float32' as const, pixelRange: '0-255' as const,
  resize: 'direct-bilinear' as const,
  outputFloats: 10, outputBytes: 40,
  /** Order of the five points in the output tensor, as documented by the model card. */
  pointOrder: Object.freeze(['eye-a', 'eye-b', 'nose', 'mouth-corner-a', 'mouth-corner-b'] as const),
  xmlSha256: '636c547fd4d784d81be1be7bafc6376396aae60fa8e91664566ddc562f993f2c',
  binSha256: '0700711ab6d1a738cc16fafda2b040de8e9e0cc8b13430ee3ddd6abbe8c81969',
  xmlBytes: 43654, binBytes: 762464,
  licenseSpdx: 'Apache-2.0' as const,
  licenseSha256: 'c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4',
  sourceCommit: 'eda1863a6d60b09551df9d039cff2377d6ddd4d6',
  /** Documented requirement of the model: the input is a tight face crop. */
  faceLocationRequirement: 'tight-crop' as const,
})

export type FaceLandmarkParameterBasis = 'design-prior-unmeasured' | 'model-card' | 'definition'

export const FACE_LANDMARK_POLICY = Object.freeze({
  schemaVersion: 'face-landmark-policy/v1' as const,
  id: FACE_LANDMARK_POLICY_ID,
  model: FACE_LANDMARK_MODEL,
  crop: Object.freeze({
    /** The crop is the V9 box itself, covering whole pixels (floor of the low edge, ceil of the high edge), no expansion. */
    rule: 'detector-box-floor-ceil' as const,
    expansion: 0,
    /** A box clipped by the frame edge is not a tight face crop: it gets no landmarks (and so keeps the current fail-closed answer). */
    refuseClippedBox: true,
  }),
  zone: Object.freeze({
    unit: 'interocular-distance' as const,
    /** Margins around the bounding box of the five points, in interocular distances measured in frame pixels. */
    marginSides: 0.5,
    marginAbove: 0.6,
    marginBelow: 0.5,
    covers: Object.freeze(['eyes', 'nose', 'mouth'] as const),
  }),
  plausibility: Object.freeze({
    interocularMinFractionOfBoxWidth: 0.10,
    interocularMaxFractionOfBoxWidth: 0.90,
    pairsAscendingInX: true,
    eyesAboveNoseAboveMouth: true,
  }),
  claims: Object.freeze({
    faceSafety: 'unknown' as const,
    qualification: false as const,
    humanGroundTruth: 'not-performed' as const,
    accuracyMeasured: false as const,
    meaning: 'the zone is where a regressor placed eyes, nose and mouth; it is not a statement that the face is uncovered elsewhere' as const,
  }),
  parameterBasis: Object.freeze({
    'crop.rule': 'model-card' as FaceLandmarkParameterBasis,
    'crop.expansion': 'model-card' as FaceLandmarkParameterBasis,
    'zone.marginSides': 'design-prior-unmeasured' as FaceLandmarkParameterBasis,
    'zone.marginAbove': 'design-prior-unmeasured' as FaceLandmarkParameterBasis,
    'zone.marginBelow': 'design-prior-unmeasured' as FaceLandmarkParameterBasis,
    'plausibility.interocularMinFractionOfBoxWidth': 'design-prior-unmeasured' as FaceLandmarkParameterBasis,
    'plausibility.interocularMaxFractionOfBoxWidth': 'design-prior-unmeasured' as FaceLandmarkParameterBasis,
    'plausibility.pairsAscendingInX': 'design-prior-unmeasured' as FaceLandmarkParameterBasis,
    'plausibility.eyesAboveNoseAboveMouth': 'definition' as FaceLandmarkParameterBasis,
  }),
})
export const FACE_LANDMARK_POLICY_SHA256 = calculateCanonicalHash(FACE_LANDMARK_POLICY)

export type NormalizedPoint = readonly [number, number]
/** Five points, in the order of `FACE_LANDMARK_MODEL.pointOrder`. */
export type FaceLandmarkPoints = readonly [NormalizedPoint, NormalizedPoint, NormalizedPoint, NormalizedPoint, NormalizedPoint]
export type FaceBoxXYXY = readonly [number, number, number, number]

export const FACE_LANDMARK_REASONS = Object.freeze([
  'TENSOR_SIZE', 'TENSOR_NOT_FINITE', 'TENSOR_OUT_OF_RANGE',
  'EYES_OUT_OF_ORDER', 'MOUTH_OUT_OF_ORDER', 'VERTICAL_ORDER', 'INTEROCULAR_TOO_SMALL', 'INTEROCULAR_TOO_LARGE', 'BOX_DEGENERATE',
] as const)
export type FaceLandmarkReason = (typeof FACE_LANDMARK_REASONS)[number]

/**
 * Reads the raw 40 bytes of the model output (10 little-endian float32) as five points in the CROP's normalized space.
 * Anything that is not finite or not inside [0, 1] is refused: a regressor that leaves the crop is not describing this face.
 */
export function decodeFaceLandmarkTensor(bytes: Uint8Array): Readonly<{ ok: true; points: FaceLandmarkPoints } | { ok: false; reason: FaceLandmarkReason }> {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== FACE_LANDMARK_MODEL.outputBytes) return { ok: false, reason: 'TENSOR_SIZE' }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const values: number[] = []
  for (let index = 0; index < FACE_LANDMARK_MODEL.outputFloats; index += 1) {
    const value = view.getFloat32(index * 4, true)
    if (!Number.isFinite(value)) return { ok: false, reason: 'TENSOR_NOT_FINITE' }
    if (value < 0 || value > 1) return { ok: false, reason: 'TENSOR_OUT_OF_RANGE' }
    values.push(value)
  }
  const point = (index: number): NormalizedPoint => Object.freeze([values[index * 2]!, values[index * 2 + 1]!] as const)
  return { ok: true, points: Object.freeze([point(0), point(1), point(2), point(3), point(4)] as const) as FaceLandmarkPoints }
}

/** Maps crop-normalized points into the normalized frame, through the box that was cropped. */
export function landmarksInFrame(box: FaceBoxXYXY, points: FaceLandmarkPoints): FaceLandmarkPoints {
  const width = box[2] - box[0], height = box[3] - box[1]
  const mapped = points.map((point) => Object.freeze([box[0] + point[0] * width, box[1] + point[1] * height] as const))
  return Object.freeze(mapped) as unknown as FaceLandmarkPoints
}

export type FaceLandmarkZone = Readonly<{
  /** Protected rectangle in the normalized frame, [left, top, right, bottom], clamped to the frame. */
  zoneXYXY: FaceBoxXYXY
  /** Distance between the two eye points in frame pixels; the unit of the margins. */
  interocularPx: number
  /** The five points in the normalized frame. */
  points: FaceLandmarkPoints
}>

/**
 * Checks the five crop-normalized points describe a face seen roughly upright and builds the protected zone, or says why not.
 * `frame` is the pixel size of the frame the box is normalized to: the margins are in pixels of that frame, not of the crop.
 */
export function faceLandmarkZone(
  box: FaceBoxXYXY, frame: Readonly<{ width: number; height: number }>, points: FaceLandmarkPoints,
): Readonly<{ ok: true; zone: FaceLandmarkZone } | { ok: false; reason: FaceLandmarkReason }> {
  const policy = FACE_LANDMARK_POLICY
  const boxWidthPx = (box[2] - box[0]) * frame.width, boxHeightPx = (box[3] - box[1]) * frame.height
  if (!(boxWidthPx > 0) || !(boxHeightPx > 0) || !(frame.width > 0) || !(frame.height > 0)) return { ok: false, reason: 'BOX_DEGENERATE' }
  const [eyeA, eyeB, nose, mouthA, mouthB] = points
  if (policy.plausibility.pairsAscendingInX) {
    if (!(eyeA[0] < eyeB[0])) return { ok: false, reason: 'EYES_OUT_OF_ORDER' }
    if (!(mouthA[0] < mouthB[0])) return { ok: false, reason: 'MOUTH_OUT_OF_ORDER' }
  }
  const eyeY = (eyeA[1] + eyeB[1]) / 2, mouthY = (mouthA[1] + mouthB[1]) / 2
  if (policy.plausibility.eyesAboveNoseAboveMouth && !(eyeY < nose[1] && nose[1] < mouthY)) return { ok: false, reason: 'VERTICAL_ORDER' }
  const interocularPx = Math.hypot((eyeB[0] - eyeA[0]) * boxWidthPx, (eyeB[1] - eyeA[1]) * boxHeightPx)
  if (interocularPx < policy.plausibility.interocularMinFractionOfBoxWidth * boxWidthPx) return { ok: false, reason: 'INTEROCULAR_TOO_SMALL' }
  if (interocularPx > policy.plausibility.interocularMaxFractionOfBoxWidth * boxWidthPx) return { ok: false, reason: 'INTEROCULAR_TOO_LARGE' }

  const inFrame = landmarksInFrame(box, points)
  const xs = inFrame.map((point) => point[0]), ys = inFrame.map((point) => point[1])
  const marginSidesX = (policy.zone.marginSides * interocularPx) / frame.width
  const marginAboveY = (policy.zone.marginAbove * interocularPx) / frame.height
  const marginBelowY = (policy.zone.marginBelow * interocularPx) / frame.height
  const clamp = (value: number) => Math.min(1, Math.max(0, value))
  const zone: FaceBoxXYXY = Object.freeze([
    clamp(Math.min(...xs) - marginSidesX), clamp(Math.min(...ys) - marginAboveY),
    clamp(Math.max(...xs) + marginSidesX), clamp(Math.max(...ys) + marginBelowY),
  ] as const)
  return { ok: true, zone: Object.freeze({ zoneXYXY: zone, interocularPx: interocularPx, points: inFrame }) }
}

/** Both reads in one: raw tensor to zone, or the reason there is none. */
export function faceLandmarkZoneFromTensor(
  box: FaceBoxXYXY, frame: Readonly<{ width: number; height: number }>, tensor: Uint8Array,
): Readonly<{ ok: true; zone: FaceLandmarkZone } | { ok: false; reason: FaceLandmarkReason }> {
  const decoded = decodeFaceLandmarkTensor(tensor)
  if (!decoded.ok) return decoded
  return faceLandmarkZone(box, frame, decoded.points)
}

/** Closed-rectangle overlap, the same convention as the box clearance: touching counts. */
export function zoneOverlapsBounds(zone: FaceBoxXYXY, bounds: Readonly<{ x: number; y: number; width: number; height: number }>): boolean {
  return !(zone[2] < bounds.x || zone[0] > bounds.x + bounds.width || zone[3] < bounds.y || zone[1] > bounds.y + bounds.height)
}
