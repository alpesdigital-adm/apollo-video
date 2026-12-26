import { createHash } from 'node:crypto'
import { calculateCanonicalHash } from './canonical-hash.ts'
import { FACE_EVIDENCE_POLICY } from './face-evidence-policy.ts'
import {
  FACE_LANDMARK_MODEL, FACE_LANDMARK_POLICY, FACE_LANDMARK_POLICY_SHA256, faceLandmarkZoneFromTensor,
  type FaceBoxXYXY, type FaceLandmarkPoints, type FaceLandmarkReason,
} from './face-landmarks.ts'
import { freeze, frame, invalid, keys, sha } from './face-producer-envelope-v2.ts'
import type { FaceSourceEvidenceStream } from './face-source-evidence-stream.ts'

/**
 * W70. The landmark evidence of one SOURCE: for the faces the V9 detector found in a sampled frame, the raw output of the
 * 5-point regressor on the crop of exactly that box, sealed, and tied to the detector evidence it refines.
 *
 * It is a SIBLING of `face-producer-envelope/v3`, not a field of it: that envelope is sealed, persisted and public, and a
 * landmark never replaces a detection. A landmark counts only when the frame (`imageSha256`) and the box are exactly those of a
 * trusted sample of the detector stream; everything else is listed as untrusted with its reasons and never used. Absence of a
 * landmark is not an error: it keeps the box-only behavior, which is the fail-closed one.
 */
export const FACE_LANDMARK_ENVELOPE_SCHEMA = 'face-landmark-envelope/v1' as const
export const FACE_LANDMARK_MAX_FACES_PER_SAMPLE = 200
const FACE_REFUSAL_CODES = Object.freeze(['CLIPPED_BOX', 'CROP_UNAVAILABLE', 'REGRESSOR_ERROR'] as const)
export type FaceLandmarkRefusalCode = (typeof FACE_REFUSAL_CODES)[number]

export type FaceLandmarkProducerV1 = Readonly<{
  name: 'openvino-landmarks-regression-retail-0009'
  platform: 'win32' | 'linux'
  pythonVersion: string; openvinoVersion: string; opencvVersion: string; numpyVersion: string
  pythonExecutableSha256: string; bridgeSha256: string
  modelXmlSha256: string; modelBinSha256: string
}>
export type FaceLandmarkFaceV1 = Readonly<
  | { boxXYXY: FaceBoxXYXY; status: 'observed'; refusal: null; rawOutputBase64: string; rawOutputSha256: string }
  | { boxXYXY: FaceBoxXYXY; status: 'refused'; refusal: FaceLandmarkRefusalCode; rawOutputBase64: null; rawOutputSha256: null }
>
export type FaceLandmarkSampleV1 = Readonly<{ sourceFrame: number; imageSha256: string; faces: readonly FaceLandmarkFaceV1[] }>
export type FaceLandmarkEnvelopeV1Input = Readonly<{
  workspaceId: string
  sourceArtifactId: string; sourceSha256: string
  /** `envelopeHash` of the V3 detector envelope whose boxes were cropped. */
  faceEnvelopeHash: string
  window: Readonly<{ startSourceFrame: number; endSourceFrame: number }>
  policySha256: string
  producer: FaceLandmarkProducerV1
  samples: readonly FaceLandmarkSampleV1[]
}>
export type FaceLandmarkEnvelopeV1 = Readonly<FaceLandmarkEnvelopeV1Input & {
  schemaVersion: typeof FACE_LANDMARK_ENVELOPE_SCHEMA
  faceSafety: 'unknown'
  envelopeHash: string
}>

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const VERSION = /^[A-Za-z0-9][A-Za-z0-9._+/-]{0,127}$/
const sha256Of = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

function validBox(box: unknown): box is FaceBoxXYXY {
  return Array.isArray(box) && box.length === 4 && box.every((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1) &&
    (box[0] as number) < (box[2] as number) && (box[1] as number) < (box[3] as number)
}

/** The 40 raw bytes of a face entry, or null when it has none. Throws when the entry lies about them. */
export function faceLandmarkRawBytes(face: FaceLandmarkFaceV1): Uint8Array | null {
  if (face.status !== 'observed') return null
  const bytes = Buffer.from(face.rawOutputBase64, 'base64')
  if (bytes.byteLength !== FACE_LANDMARK_MODEL.outputBytes || bytes.toString('base64') !== face.rawOutputBase64) invalid('Landmark raw output is not canonical base64 of 40 bytes')
  if (sha256Of(bytes) !== face.rawOutputSha256) invalid('Landmark raw output does not match its SHA-256')
  return new Uint8Array(bytes)
}

export function createFaceLandmarkEnvelopeV1(input: FaceLandmarkEnvelopeV1Input): FaceLandmarkEnvelopeV1 {
  keys(input, ['workspaceId', 'sourceArtifactId', 'sourceSha256', 'faceEnvelopeHash', 'window', 'policySha256', 'producer', 'samples'], 'Landmark envelope')
  if (!ID.test(input.workspaceId) || !ID.test(input.sourceArtifactId) || !sha(input.sourceSha256) || !sha(input.faceEnvelopeHash) || !sha(input.policySha256)) {
    invalid('Landmark envelope identity is invalid')
  }
  keys(input.window, ['startSourceFrame', 'endSourceFrame'], 'Landmark window')
  if (!frame(input.window.startSourceFrame) || !frame(input.window.endSourceFrame) || input.window.endSourceFrame <= input.window.startSourceFrame ||
      input.window.endSourceFrame - input.window.startSourceFrame > FACE_EVIDENCE_POLICY.sampling.maxWindowFrames) invalid('Landmark window is invalid')
  const producer = input.producer
  keys(producer, ['name', 'platform', 'pythonVersion', 'openvinoVersion', 'opencvVersion', 'numpyVersion', 'pythonExecutableSha256', 'bridgeSha256', 'modelXmlSha256', 'modelBinSha256'], 'Landmark producer')
  if (producer.name !== 'openvino-landmarks-regression-retail-0009' || (producer.platform !== 'win32' && producer.platform !== 'linux') ||
      ![producer.pythonVersion, producer.openvinoVersion, producer.opencvVersion, producer.numpyVersion].every((value) => typeof value === 'string' && VERSION.test(value)) ||
      ![producer.pythonExecutableSha256, producer.bridgeSha256, producer.modelXmlSha256, producer.modelBinSha256].every(sha)) invalid('Landmark producer is invalid')
  if (!Array.isArray(input.samples) || input.samples.length > FACE_EVIDENCE_POLICY.sampling.maxSamplesPerWindow) invalid('Landmark samples are invalid')
  let previous = -1
  for (const sample of input.samples) {
    keys(sample, ['sourceFrame', 'imageSha256', 'faces'], 'Landmark sample')
    if (!frame(sample.sourceFrame) || sample.sourceFrame < input.window.startSourceFrame || sample.sourceFrame >= input.window.endSourceFrame ||
        sample.sourceFrame <= previous) invalid('Landmark samples must be ascending and inside the window')
    previous = sample.sourceFrame
    if (!sha(sample.imageSha256) || !Array.isArray(sample.faces) || sample.faces.length > FACE_LANDMARK_MAX_FACES_PER_SAMPLE) invalid('Landmark sample is invalid')
    for (const face of sample.faces) {
      keys(face, ['boxXYXY', 'status', 'refusal', 'rawOutputBase64', 'rawOutputSha256'], 'Landmark face')
      if (!validBox(face.boxXYXY)) invalid('Landmark face box is invalid')
      if (face.status === 'observed') {
        if (face.refusal !== null || typeof face.rawOutputBase64 !== 'string' || !sha(face.rawOutputSha256)) invalid('Observed landmark face must carry its raw output')
        faceLandmarkRawBytes(face)
      } else if (face.status === 'refused') {
        if (!(FACE_REFUSAL_CODES as readonly unknown[]).includes(face.refusal) || face.rawOutputBase64 !== null || face.rawOutputSha256 !== null) invalid('Refused landmark face is invalid')
      } else invalid('Landmark face status is invalid')
    }
  }
  const body = { schemaVersion: FACE_LANDMARK_ENVELOPE_SCHEMA, faceSafety: 'unknown' as const, ...input }
  return freeze(JSON.parse(JSON.stringify({ ...body, envelopeHash: calculateCanonicalHash(body) }))) as FaceLandmarkEnvelopeV1
}

export function faceLandmarkEnvelopeSealIntact(envelope: FaceLandmarkEnvelopeV1): boolean {
  try {
    const { schemaVersion, faceSafety, envelopeHash, ...input } = envelope
    if (schemaVersion !== FACE_LANDMARK_ENVELOPE_SCHEMA || faceSafety !== 'unknown') return false
    return createFaceLandmarkEnvelopeV1(input as FaceLandmarkEnvelopeV1Input).envelopeHash === envelopeHash
  } catch { return false }
}

/**
 * Landmark producers the product trusts. A sealed envelope proves what ran; this list says whether that is something accepted.
 * It is EMPTY: no parity receipt exists for any platform yet, so landmark evidence read in production is unauthenticated and
 * buys nothing (box-only behavior). Tests and the measurement inject their own list explicitly.
 */
export const ACCEPTED_FACE_LANDMARK_PRODUCERS: readonly FaceLandmarkProducerV1[] = Object.freeze([])

export type FaceLandmarkExpectation = Readonly<{
  workspaceId: string
  acceptedProducers?: readonly FaceLandmarkProducerV1[]
}>
export type FaceLandmarkSourceFace = Readonly<{
  boxXYXY: FaceBoxXYXY
  /** Protected rectangle (eyes, nose, mouth plus margin) in the normalized frame. */
  zoneXYXY: FaceBoxXYXY
  interocularPx: number
  points: FaceLandmarkPoints
}>
export type FaceLandmarkRefusedFace = Readonly<{ boxXYXY: FaceBoxXYXY; reason: FaceLandmarkReason | FaceLandmarkRefusalCode | 'BOX_NOT_IN_FACE_STREAM' | 'DETECTION_CLIPPED' | 'RAW_OUTPUT_INVALID' }>
export type FaceLandmarkSourceSample = Readonly<{
  sourceFrame: number; envelopeHash: string; imageSha256: string
  faces: readonly FaceLandmarkSourceFace[]
  refused: readonly FaceLandmarkRefusedFace[]
}>
export type UntrustedFaceLandmarkEvidence = Readonly<{ envelopeHash: string; startSourceFrame: number; endSourceFrame: number; reasons: readonly string[] }>
export type FaceLandmarkSourceStream = Readonly<{
  schemaVersion: 'face-landmark-source-stream/v1'
  policySha256: string
  faceStreamHash: string
  sourceArtifactId: string; sourceSha256: string
  samples: readonly FaceLandmarkSourceSample[]
  untrusted: readonly UntrustedFaceLandmarkEvidence[]
  streamHash: string
}>

const sameBox = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((value, index) => value === b[index])
const sameProducer = (a: FaceLandmarkProducerV1, b: FaceLandmarkProducerV1) => calculateCanonicalHash(a) === calculateCanonicalHash(b)

function envelopeReasons(
  envelope: FaceLandmarkEnvelopeV1, faceStream: FaceSourceEvidenceStream, expected: FaceLandmarkExpectation,
): string[] {
  const reasons: string[] = []
  if (envelope.schemaVersion !== FACE_LANDMARK_ENVELOPE_SCHEMA || !faceLandmarkEnvelopeSealIntact(envelope)) return ['ENVELOPE_SEAL_INVALID']
  if (envelope.workspaceId !== expected.workspaceId) reasons.push('SCOPE_MISMATCH')
  if (envelope.sourceArtifactId !== faceStream.sourceArtifactId || envelope.sourceSha256 !== faceStream.sourceSha256) reasons.push('SOURCE_MISMATCH')
  if (envelope.policySha256 !== FACE_LANDMARK_POLICY_SHA256) reasons.push('POLICY_MISMATCH')
  if (envelope.producer.modelXmlSha256 !== FACE_LANDMARK_MODEL.xmlSha256 || envelope.producer.modelBinSha256 !== FACE_LANDMARK_MODEL.binSha256) reasons.push('MODEL_MISMATCH')
  if (!(expected.acceptedProducers ?? ACCEPTED_FACE_LANDMARK_PRODUCERS).some((accepted) => sameProducer(accepted, envelope.producer))) reasons.push('PRODUCER_NOT_ACCEPTED')
  if (!faceStream.trustedWindows.some((window) => window.envelopeHash === envelope.faceEnvelopeHash)) reasons.push('FACE_ENVELOPE_NOT_TRUSTED')
  const bySourceFrame = new Map(faceStream.samples.map((sample) => [sample.sourceFrame, sample]))
  for (const sample of envelope.samples) {
    const detected = bySourceFrame.get(sample.sourceFrame)
    if (!detected || detected.status !== 'observed') { reasons.push('SAMPLE_NOT_IN_FACE_STREAM'); continue }
    if (detected.envelopeHash !== envelope.faceEnvelopeHash) reasons.push('SAMPLE_FROM_OTHER_FACE_ENVELOPE')
    if (detected.imageSha256 !== sample.imageSha256) reasons.push('IMAGE_MISMATCH')
  }
  return reasons
}

/**
 * Merges the landmark envelopes that are sealed, from an accepted producer, about this source, and bound to trusted detector
 * samples of the same frame. A face whose box is not exactly a detection of that sample, whose detection was clipped, or whose
 * output is not a plausible face, is listed as `refused` and yields no zone.
 */
export function collectFaceLandmarkSourceStream(
  envelopes: readonly FaceLandmarkEnvelopeV1[], faceStream: FaceSourceEvidenceStream, expected: FaceLandmarkExpectation,
): FaceLandmarkSourceStream {
  const ordered = [...envelopes].sort((left, right) => left.window.startSourceFrame - right.window.startSourceFrame ||
    left.envelopeHash.localeCompare(right.envelopeHash))
  const reasonsBy = new Map<string, string[]>()
  const built = new Map<string, FaceLandmarkSourceSample[]>()
  for (const envelope of ordered) {
    if (reasonsBy.has(envelope.envelopeHash)) continue
    const reasons = envelopeReasons(envelope, faceStream, expected)
    reasonsBy.set(envelope.envelopeHash, reasons)
    if (reasons.length > 0) continue
    const detections = new Map(faceStream.samples.map((sample) => [sample.sourceFrame, sample]))
    const samples: FaceLandmarkSourceSample[] = []
    for (const sample of envelope.samples) {
      const detected = detections.get(sample.sourceFrame)!
      const faces: FaceLandmarkSourceFace[] = []
      const refused: FaceLandmarkRefusedFace[] = []
      for (const face of sample.faces) {
        const detection = detected.detections.find((candidate) => sameBox(candidate.boxXYXY, face.boxXYXY))
        if (!detection) { refused.push({ boxXYXY: face.boxXYXY, reason: 'BOX_NOT_IN_FACE_STREAM' }); continue }
        if (face.status === 'refused') { refused.push({ boxXYXY: face.boxXYXY, reason: face.refusal }); continue }
        if (detection.clipped && FACE_LANDMARK_POLICY.crop.refuseClippedBox) { refused.push({ boxXYXY: face.boxXYXY, reason: 'DETECTION_CLIPPED' }); continue }
        let bytes: Uint8Array | null = null
        try { bytes = faceLandmarkRawBytes(face) } catch { bytes = null }
        if (!bytes) { refused.push({ boxXYXY: face.boxXYXY, reason: 'RAW_OUTPUT_INVALID' }); continue }
        const zone = faceLandmarkZoneFromTensor(face.boxXYXY, { width: detected.frameWidth, height: detected.frameHeight }, bytes)
        if (!zone.ok) { refused.push({ boxXYXY: face.boxXYXY, reason: zone.reason }); continue }
        faces.push(Object.freeze({ boxXYXY: face.boxXYXY, zoneXYXY: zone.zone.zoneXYXY, interocularPx: zone.zone.interocularPx, points: zone.zone.points }))
      }
      samples.push(Object.freeze({ sourceFrame: sample.sourceFrame, envelopeHash: envelope.envelopeHash, imageSha256: sample.imageSha256,
        faces: Object.freeze(faces), refused: Object.freeze(refused) }))
    }
    built.set(envelope.envelopeHash, samples)
  }
  // A frame seen by two windows must be seen identically, or both windows are contradicted.
  const keyOf = (sample: FaceLandmarkSourceSample) => calculateCanonicalHash({ imageSha256: sample.imageSha256, faces: sample.faces, refused: sample.refused })
  const seen = new Map<number, { key: string; envelopeHash: string }>()
  for (const envelope of ordered) {
    if ((reasonsBy.get(envelope.envelopeHash)?.length ?? 1) > 0) continue
    for (const sample of built.get(envelope.envelopeHash) ?? []) {
      const previous = seen.get(sample.sourceFrame)
      const key = keyOf(sample)
      if (previous && previous.key !== key) {
        for (const hash of [previous.envelopeHash, envelope.envelopeHash]) {
          const reasons = reasonsBy.get(hash)!
          if (!reasons.includes('EVIDENCE_CONFLICT')) reasons.push('EVIDENCE_CONFLICT')
        }
      }
      if (!previous) seen.set(sample.sourceFrame, { key, envelopeHash: envelope.envelopeHash })
    }
  }
  const samples = new Map<number, FaceLandmarkSourceSample>()
  const untrusted: UntrustedFaceLandmarkEvidence[] = []
  const done = new Set<string>()
  for (const envelope of ordered) {
    if (done.has(envelope.envelopeHash)) continue
    done.add(envelope.envelopeHash)
    const reasons = reasonsBy.get(envelope.envelopeHash)!
    if (reasons.length > 0) {
      untrusted.push(Object.freeze({ envelopeHash: envelope.envelopeHash, startSourceFrame: envelope.window?.startSourceFrame ?? 0,
        endSourceFrame: envelope.window?.endSourceFrame ?? 0, reasons: Object.freeze([...new Set(reasons)].sort()) }))
      continue
    }
    for (const sample of built.get(envelope.envelopeHash)!) if (!samples.has(sample.sourceFrame)) samples.set(sample.sourceFrame, sample)
  }
  const body = {
    schemaVersion: 'face-landmark-source-stream/v1' as const,
    policySha256: FACE_LANDMARK_POLICY_SHA256,
    faceStreamHash: faceStream.streamHash,
    sourceArtifactId: faceStream.sourceArtifactId, sourceSha256: faceStream.sourceSha256,
    samples: Object.freeze([...samples.values()].sort((a, b) => a.sourceFrame - b.sourceFrame)),
    untrusted: Object.freeze(untrusted),
  }
  return Object.freeze({ ...body, streamHash: calculateCanonicalHash(body) })
}

/** The shape `evaluateFaceCaptionClearance` reads: the zones of each sampled frame, keyed by the detection box they refine. */
export type FaceLandmarkClearanceEvidence = Readonly<{
  policySha256: string
  streamHash: string
  zonesByFrame: ReadonlyMap<number, readonly Readonly<{ boxXYXY: FaceBoxXYXY; zoneXYXY: FaceBoxXYXY }>[]>
}>

export function landmarkStreamForClearance(stream: FaceLandmarkSourceStream): FaceLandmarkClearanceEvidence {
  return Object.freeze({
    policySha256: stream.policySha256,
    streamHash: stream.streamHash,
    zonesByFrame: new Map(stream.samples.map((sample) => [sample.sourceFrame,
      Object.freeze(sample.faces.map((face) => Object.freeze({ boxXYXY: face.boxXYXY, zoneXYXY: face.zoneXYXY })))] as const)),
  })
}
