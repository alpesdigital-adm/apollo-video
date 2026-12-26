import assert from 'node:assert/strict'
import test from 'node:test'

import {
  ACCEPTED_FACE_LANDMARK_PRODUCERS, collectFaceLandmarkSourceStream, createFaceLandmarkEnvelopeV1, faceLandmarkEnvelopeSealIntact,
  faceLandmarkRawBytes, landmarkStreamForClearance,
} from '../../src/v2/domain/face-landmark-evidence.ts'
import { FACE_LANDMARK_POLICY_SHA256, faceLandmarkZone } from '../../src/v2/domain/face-landmarks.ts'
import { collectFaceSourceEvidenceStream } from '../../src/v2/domain/face-source-evidence-stream.ts'
import { sealedSourceWindow, sourceExpectation } from './helpers/face-source-envelope-v3.mjs'
import {
  FRONTAL_POINTS, landmarkEnvelopeInput, landmarkExpectation, landmarkProducer, observedFace, refusedFace, sealedLandmarkEnvelope, sha256, tensorBytes,
} from './helpers/face-landmark-envelope.mjs'

/**
 * W70: the landmark envelope is a SIBLING of the sealed detector envelope. A landmark counts only for the exact frame and box of a
 * trusted detector sample, from a producer the product accepts, under this policy and model. Everything else is listed, never used.
 */
const BIG = [0.9, 0.30, 0.05, 0.70, 0.95]
const detectorStream = (rowsAt = () => [BIG], windows = [{ start: 0, end: 300 }]) =>
  collectFaceSourceEvidenceStream(windows.map(({ start, end }) => sealedSourceWindow({ start, end, rowsAt })), sourceExpectation())
const FACE_STREAM = detectorStream()
const collect = (envelopes, faceStream = FACE_STREAM, expected = landmarkExpectation()) => collectFaceLandmarkSourceStream(envelopes, faceStream, expected)
const only = (stream) => { assert.equal(stream.untrusted.length, 1); return stream.untrusted[0].reasons }

test('the product accepts no landmark producer yet: without an injected list, even a valid sealed envelope buys nothing', () => {
  assert.equal(ACCEPTED_FACE_LANDMARK_PRODUCERS.length, 0)
  const stream = collectFaceLandmarkSourceStream([sealedLandmarkEnvelope(FACE_STREAM)], FACE_STREAM, { workspaceId: 'workspace-1' })
  assert.equal(stream.samples.length, 0)
  assert.deepEqual([...only(stream)], ['PRODUCER_NOT_ACCEPTED'])
})

test('a sealed envelope from an accepted producer, bound to trusted detector samples, yields one zone per detected face', () => {
  const envelope = sealedLandmarkEnvelope(FACE_STREAM)
  const stream = collect([envelope])
  assert.deepEqual(stream.untrusted, [])
  assert.equal(stream.samples.length, 60, 'one entry per detector sample of the 300-frame window at a 5-frame cadence')
  assert.match(stream.streamHash, /^[a-f0-9]{64}$/)
  assert.equal(stream.faceStreamHash, FACE_STREAM.streamHash)
  assert.equal(stream.policySha256, FACE_LANDMARK_POLICY_SHA256)
  const sample = stream.samples.find((entry) => entry.sourceFrame === 100)
  assert.equal(sample.faces.length, 1); assert.deepEqual(sample.refused, [])
  const expected = faceLandmarkZone(sample.faces[0].boxXYXY, { width: 1280, height: 720 }, faceLandmarkZoneFromFixture(sample.faces[0].boxXYXY))
  assert.deepEqual(sample.faces[0].zoneXYXY, expected.zone.zoneXYXY)
  const evidence = landmarkStreamForClearance(stream)
  assert.equal(evidence.streamHash, stream.streamHash)
  assert.deepEqual(evidence.zonesByFrame.get(100)[0].boxXYXY, sample.faces[0].boxXYXY)
  assert.deepEqual(evidence.zonesByFrame.get(100)[0].zoneXYXY, sample.faces[0].zoneXYXY)
})
/** The crop-space points the fixture encodes, decoded the same way the collector does. */
function faceLandmarkZoneFromFixture() { return FRONTAL_POINTS.map((point) => [Math.fround(point[0]), Math.fround(point[1])]) }

test('the stream is the same whatever the order of the envelopes, and a different landmark is a different stream', () => {
  const twoWindows = detectorStream(() => [BIG], [{ start: 0, end: 150 }, { start: 150, end: 300 }])
  const first = sealedLandmarkEnvelope(twoWindows, { windowIndex: 0 }), second = sealedLandmarkEnvelope(twoWindows, { windowIndex: 1 })
  const forward = collect([first, second], twoWindows), backward = collect([second, first], twoWindows)
  assert.equal(forward.streamHash, backward.streamHash)
  assert.equal(forward.samples.length, 60)
  const moved = sealedLandmarkEnvelope(twoWindows, { windowIndex: 0, faceFor: (box) => observedFace(box, FRONTAL_POINTS.map(([x, y]) => [x, Math.min(1, y + 0.02)])) })
  assert.notEqual(collect([moved, second], twoWindows).streamHash, forward.streamHash)
})

test('a landmark envelope is sealed: it is deterministic, tamper-evident and refuses what is not a raw 40-byte output', () => {
  const input = landmarkEnvelopeInput(FACE_STREAM)
  const envelope = createFaceLandmarkEnvelopeV1(input)
  assert.equal(createFaceLandmarkEnvelopeV1(input).envelopeHash, envelope.envelopeHash)
  assert.equal(envelope.faceSafety, 'unknown')
  assert.equal(faceLandmarkEnvelopeSealIntact(envelope), true)
  const tampered = JSON.parse(JSON.stringify(envelope))
  tampered.samples[3].faces[0].rawOutputBase64 = tensorBytes(FRONTAL_POINTS.map(([x, y]) => [y, x])).toString('base64')
  assert.equal(faceLandmarkEnvelopeSealIntact(tampered), false)
  assert.deepEqual([...only(collect([tampered]))], ['ENVELOPE_SEAL_INVALID'])
  const relabelled = JSON.parse(JSON.stringify(envelope)); relabelled.producer.platform = 'linux'
  assert.equal(faceLandmarkEnvelopeSealIntact(relabelled), false)

  const withFace = (face) => ({ ...input, samples: input.samples.map((sample, index) => (index === 0 ? { ...sample, faces: [face] } : sample)) })
  const good = observedFace(BIG.slice(1))
  assert.throws(() => createFaceLandmarkEnvelopeV1(withFace({ ...good, rawOutputSha256: 'a'.repeat(64) })), /SHA-256/)
  assert.throws(() => createFaceLandmarkEnvelopeV1(withFace({ ...good, rawOutputBase64: Buffer.alloc(39).toString('base64'), rawOutputSha256: sha256(Buffer.alloc(39)) })), /40 bytes/)
  assert.throws(() => createFaceLandmarkEnvelopeV1(withFace({ ...refusedFace(BIG.slice(1)), rawOutputBase64: good.rawOutputBase64 })), /Refused landmark face/)
  assert.throws(() => createFaceLandmarkEnvelopeV1(withFace({ ...good, boxXYXY: [0.7, 0.05, 0.3, 0.95] })), /box/)
  assert.throws(() => createFaceLandmarkEnvelopeV1({ ...input, extra: 1 }))
  assert.throws(() => createFaceLandmarkEnvelopeV1({ ...input, window: { startSourceFrame: 10, endSourceFrame: 10 } }), /window/)
  assert.throws(() => createFaceLandmarkEnvelopeV1({ ...input, samples: [input.samples[1], input.samples[0]] }), /ascending/)
  assert.throws(() => createFaceLandmarkEnvelopeV1({ ...input, producer: { ...input.producer, name: 'other' } }), /producer/)
  assert.equal(faceLandmarkRawBytes(refusedFace(BIG.slice(1))), null)
})

test('an envelope that is about another scope, source, policy, model, producer or detector evidence is untrusted, with the reason', () => {
  const reasonsOf = (envelope, expected = landmarkExpectation(), faceStream = FACE_STREAM) => [...only(collect([envelope], faceStream, expected))]
  const make = (options) => sealedLandmarkEnvelope(FACE_STREAM, options)

  assert.deepEqual(reasonsOf(make(), landmarkExpectation({ workspaceId: 'workspace-2' })), ['SCOPE_MISMATCH'])
  assert.deepEqual(reasonsOf(make({ overrides: { sourceSha256: 'f'.repeat(64) } })), ['SOURCE_MISMATCH'])
  assert.deepEqual(reasonsOf(make({ overrides: { sourceArtifactId: 'source-2' } })), ['SOURCE_MISMATCH'])
  assert.deepEqual(reasonsOf(make({ overrides: { policySha256: 'e'.repeat(64) } })), ['POLICY_MISMATCH'])
  const otherModel = landmarkProducer({ modelBinSha256: '1'.repeat(64) })
  assert.deepEqual(reasonsOf(make({ producer: otherModel }), landmarkExpectation({ acceptedProducers: [otherModel] })), ['MODEL_MISMATCH'])
  assert.deepEqual(reasonsOf(make({ producer: landmarkProducer({ platform: 'linux' }) })), ['PRODUCER_NOT_ACCEPTED'])
  assert.deepEqual(reasonsOf(make({ producer: landmarkProducer({ bridgeSha256: '2'.repeat(64) }) })), ['PRODUCER_NOT_ACCEPTED'])
  assert.deepEqual(reasonsOf(make({ overrides: { faceEnvelopeHash: 'e'.repeat(64) } })), ['FACE_ENVELOPE_NOT_TRUSTED', 'SAMPLE_FROM_OTHER_FACE_ENVELOPE'])

  const input = landmarkEnvelopeInput(FACE_STREAM)
  const rebuilt = (samples) => createFaceLandmarkEnvelopeV1({ ...input, samples })
  assert.deepEqual(reasonsOf(rebuilt(input.samples.map((sample) => ({ ...sample, imageSha256: '9'.repeat(64) })))), ['IMAGE_MISMATCH'])
  assert.deepEqual(reasonsOf(rebuilt([{ sourceFrame: 2, imageSha256: input.samples[0].imageSha256, faces: [] }, ...input.samples.slice(1)])), ['SAMPLE_NOT_IN_FACE_STREAM'])
  // a frame that the detector saw in ANOTHER window cannot be refined by an envelope that names this window
  const twoWindows = detectorStream(() => [BIG], [{ start: 0, end: 150 }, { start: 150, end: 300 }])
  const crossed = landmarkEnvelopeInput(twoWindows, { windowIndex: 0 })
  const stray = landmarkEnvelopeInput(twoWindows, { windowIndex: 1 }).samples[0]
  const crossedEnvelope = createFaceLandmarkEnvelopeV1({ ...crossed, window: { startSourceFrame: 0, endSourceFrame: 300 }, samples: [...crossed.samples, stray] })
  assert.deepEqual(reasonsOf(crossedEnvelope, landmarkExpectation(), twoWindows), ['SAMPLE_FROM_OTHER_FACE_ENVELOPE'])
})

test('two envelopes that disagree about the same frame contradict each other: neither is used', () => {
  const left = sealedLandmarkEnvelope(FACE_STREAM)
  const right = sealedLandmarkEnvelope(FACE_STREAM, { faceFor: (box) => observedFace(box, FRONTAL_POINTS.map(([x, y]) => [x, Math.min(1, y + 0.03)])) })
  const stream = collect([left, right])
  assert.equal(stream.samples.length, 0)
  assert.equal(stream.untrusted.length, 2)
  for (const entry of stream.untrusted) assert.ok(entry.reasons.includes('EVIDENCE_CONFLICT'))
  // the same envelope delivered twice is not a conflict
  assert.equal(collect([left, left]).samples.length, 60)
})

test('a face the regressor did not describe plausibly is listed as refused and yields no zone; the sample keeps its other faces', () => {
  const refusedFirst = collect([sealedLandmarkEnvelope(FACE_STREAM, { faceFor: (box) => refusedFace(box, 'CROP_UNAVAILABLE') })])
  assert.equal(refusedFirst.samples[0].faces.length, 0)
  assert.equal(refusedFirst.samples[0].refused[0].reason, 'CROP_UNAVAILABLE')

  const nonFinite = (() => { const bytes = tensorBytes(); bytes.writeFloatLE(Number.NaN, 8); return bytes })()
  const withTensor = (bytes) => collect([sealedLandmarkEnvelope(FACE_STREAM, { faceFor: (box) => ({ ...observedFace(box), rawOutputBase64: bytes.toString('base64'), rawOutputSha256: sha256(bytes) }) })])
  assert.equal(withTensor(nonFinite).samples[0].refused[0].reason, 'TENSOR_NOT_FINITE')
  const outOfRange = tensorBytes(); outOfRange.writeFloatLE(1.5, 0)
  assert.equal(withTensor(outOfRange).samples[0].refused[0].reason, 'TENSOR_OUT_OF_RANGE')
  const tinyEyes = tensorBytes([[0.49, 0.35], [0.51, 0.35], [0.5, 0.55], [0.35, 0.78], [0.65, 0.78]])
  assert.equal(withTensor(tinyEyes).samples[0].refused[0].reason, 'INTEROCULAR_TOO_SMALL')
  const swapped = tensorBytes([[0.7, 0.35], [0.3, 0.35], [0.5, 0.55], [0.35, 0.78], [0.65, 0.78]])
  assert.equal(withTensor(swapped).samples[0].refused[0].reason, 'EYES_OUT_OF_ORDER')
  for (const result of [withTensor(nonFinite), withTensor(tinyEyes)]) assert.equal(result.samples.every((sample) => sample.faces.length === 0), true)
})

test('a box that is not exactly a detection of that sample, or whose detection was clipped by the frame edge, gets no landmarks', () => {
  const unknownBox = collect([sealedLandmarkEnvelope(FACE_STREAM, { faceFor: (box) => observedFace([box[0] + 0.01, box[1], box[2], box[3]]) })])
  assert.equal(unknownBox.samples[0].refused[0].reason, 'BOX_NOT_IN_FACE_STREAM'); assert.equal(unknownBox.samples[0].faces.length, 0)

  const clippedStream = detectorStream(() => [[0.9, -0.05, 0.05, 0.40, 0.95]])
  assert.equal(clippedStream.samples[0].detections[0].clipped, true, 'the fixture really is a clipped detection')
  const clipped = collect([sealedLandmarkEnvelope(clippedStream)], clippedStream)
  assert.equal(clipped.samples[0].refused[0].reason, 'DETECTION_CLIPPED'); assert.equal(clipped.samples[0].faces.length, 0)
})
