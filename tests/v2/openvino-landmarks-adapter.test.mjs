import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

import { FACE_LANDMARK_MODEL } from '../../src/v2/domain/face-landmarks.ts'
import { tensorBytes } from './helpers/face-landmark-envelope.mjs'

const { OpenvinoLandmarks0009Regressor, FACE_LANDMARK_PROTOCOL } = await import('../../src/v2/infrastructure/perception/openvino-landmarks0009-regressor.ts')
const { LandmarkZonePixelVeto } = await import('../../src/v2/infrastructure/perception/landmark-zone-pixel-veto.ts')

/**
 * W70: the adapter distrusts its bridge. These tests run the REAL adapter (spawn, hashing, protocol checks) against a FAKE bridge
 * (a Node script standing in for the Python one, so no OpenVINO is needed): the adapter must refuse a response that names another
 * bridge, interpreter, model or protocol, a tensor that is not the 40 bytes it hashed, or a different number of frames or crops.
 * That the real bridge produces valid tensors is proven by the OpenVINO integration suite, not here.
 */
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const TENSOR = tensorBytes()
const BRIDGE = `
const [, , modelDir, bridgeSha, pythonSha] = process.argv
const mode = process.env.FAKE_LANDMARK_MODE || 'ok'
let input = ''
process.stdin.on('data', (chunk) => { input += chunk })
process.stdin.on('end', () => {
  const request = JSON.parse(input)
  if (mode === 'exit-with-code') { process.stdout.write(JSON.stringify({ error: 'MODEL_HASH_MISMATCH' })); process.exit(3) }
  if (mode === 'exit-plain') { process.stderr.write('boom\\n'); process.exit(4) }
  if (mode === 'huge') { process.stdout.write('x'.repeat(4_100_000)); return }
  if (mode === 'garbage') { process.stdout.write('not json'); return }
  const raw = Buffer.from('${TENSOR.toString('base64')}', 'base64')
  const tensorSha = '${sha256(TENSOR)}'
  const response = {
    protocol: mode === 'bad-protocol' ? 'other/v9' : '${FACE_LANDMARK_PROTOCOL}',
    bridgeSha256: mode === 'bad-bridge' ? '0'.repeat(64) : bridgeSha,
    pythonSha256: pythonSha,
    model: { xmlSha256: mode === 'bad-model' ? '1'.repeat(64) : '${FACE_LANDMARK_MODEL.xmlSha256}', binSha256: '${FACE_LANDMARK_MODEL.binSha256}' },
    runtime: { platform: process.platform === 'win32' ? 'win32' : 'linux', pythonVersion: '3.14.0', openvinoVersion: '2026.4.0', opencvVersion: '4.13.0', numpyVersion: '2.5.1' },
    frames: request.frames.slice(0, mode === 'short-frames' ? 0 : undefined).map((frame) => ({ id: frame.id, sha256: mode === 'bad-frame-hash' ? '2'.repeat(64) : frame.sha256, status: 'ok', reason: null, width: 640, height: 480 })),
    crops: request.crops.slice(0, mode === 'short-crops' ? 0 : undefined).map((crop, index) => (mode === 'error-crop' && index === 0
      ? { id: crop.id, status: 'error', reason: 'CROP_TOO_SMALL' }
      : { id: crop.id, status: 'ok', reason: null, cropRect: [10, 20, 110, 140],
          rawOutputBase64: mode === 'short-tensor' ? raw.subarray(0, 39).toString('base64') : raw.toString('base64'),
          rawOutputSha256: mode === 'bad-tensor-hash' ? '3'.repeat(64) : tensorSha })),
  }
  process.stdout.write(JSON.stringify(response))
})
`

let root, regressor, config
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'apollo-w70-adapter-'))
  await writeFile(join(root, 'bridge.cjs'), BRIDGE)
  await writeFile(join(root, 'frame.png'), Buffer.from('not really a png, the fake bridge never decodes it'))
  const pythonSha = sha256(await (await import('node:fs/promises')).readFile(process.execPath))
  config = {
    pythonExecutable: process.execPath, pythonExecutableSha256: pythonSha, pythonModulePath: root, modelDirectory: root,
    bridgePath: join(root, 'bridge.cjs'), bridgeSha256: sha256(Buffer.from(BRIDGE)), timeoutMs: 30_000,
  }
  regressor = new OpenvinoLandmarks0009Regressor(config)
})
after(async () => { delete process.env.FAKE_LANDMARK_MODE; if (root) await rm(root, { recursive: true, force: true }) })

const request = (cropCount = 1) => ({
  framesDirectory: root, frames: [{ id: 'f', file: 'frame.png' }],
  crops: Array.from({ length: cropCount }, (_unused, index) => ({ id: `c${index}`, frameId: 'f', boxXYXY: [0.3, 0.1, 0.7, 0.9] })),
})
const withMode = async (mode, run) => { process.env.FAKE_LANDMARK_MODE = mode; try { return await run() } finally { delete process.env.FAKE_LANDMARK_MODE } }
const refusedWith = (promise, code) => assert.rejects(promise, (error) => { assert.match(error.message, new RegExp(`Landmark regressor refused: ${code}`)); return true })

test('a faithful bridge response becomes a producer identity plus the raw 40-byte tensors, untouched', async () => {
  const analysis = await withMode('ok', () => regressor.regress(request(2)))
  assert.equal(analysis.producer.name, 'openvino-landmarks-regression-retail-0009')
  assert.equal(analysis.producer.bridgeSha256, config.bridgeSha256)
  assert.equal(analysis.producer.pythonExecutableSha256, config.pythonExecutableSha256)
  assert.equal(analysis.producer.modelXmlSha256, FACE_LANDMARK_MODEL.xmlSha256)
  assert.equal(analysis.frames.length, 1); assert.equal(analysis.frames[0].status, 'ok'); assert.match(analysis.frames[0].sha256, /^[a-f0-9]{64}$/)
  assert.equal(analysis.crops.length, 2)
  for (const crop of analysis.crops) {
    assert.equal(crop.status, 'ok')
    assert.deepEqual([...crop.cropRect], [10, 20, 110, 140])
    assert.deepEqual(Buffer.from(crop.rawOutput), TENSOR)
    assert.equal(crop.rawOutputSha256, sha256(TENSOR))
  }
})

test('a crop the bridge could not take is an error entry with its reason, never a missing entry', async () => {
  const analysis = await withMode('error-crop', () => regressor.regress(request(2)))
  assert.deepEqual(analysis.crops.map((crop) => [crop.id, crop.status, crop.reason]), [['c0', 'error', 'CROP_TOO_SMALL'], ['c1', 'ok', null]])
  assert.equal(analysis.crops[0].rawOutput, null)
})

test('a response that names another protocol, bridge, model, frame or tensor is refused', async () => {
  await refusedWith(withMode('bad-protocol', () => regressor.regress(request())), 'RESPONSE_IDENTITY_MISMATCH')
  await refusedWith(withMode('bad-bridge', () => regressor.regress(request())), 'RESPONSE_IDENTITY_MISMATCH')
  await refusedWith(withMode('bad-model', () => regressor.regress(request())), 'RESPONSE_MODEL_MISMATCH')
  await refusedWith(withMode('bad-frame-hash', () => regressor.regress(request())), 'RESPONSE_FRAME_MISMATCH')
  await refusedWith(withMode('short-frames', () => regressor.regress(request())), 'RESPONSE_FRAME_COUNT_MISMATCH')
  await refusedWith(withMode('short-crops', () => regressor.regress(request())), 'RESPONSE_CROP_COUNT_MISMATCH')
  await refusedWith(withMode('short-tensor', () => regressor.regress(request())), 'RESPONSE_TENSOR_HASH_MISMATCH')
  await refusedWith(withMode('bad-tensor-hash', () => regressor.regress(request())), 'RESPONSE_TENSOR_HASH_MISMATCH')
  await refusedWith(withMode('garbage', () => regressor.regress(request())), 'RESPONSE_INVALID_JSON')
  await refusedWith(withMode('huge', () => regressor.regress(request())), 'RESPONSE_TOO_LARGE')
})

test('a bridge that exits non-zero is refused with its own error code, or with the last line it wrote to stderr', async () => {
  await refusedWith(withMode('exit-with-code', () => regressor.regress(request())), 'BRIDGE_MODEL_HASH_MISMATCH')
  await refusedWith(withMode('exit-plain', () => regressor.regress(request())), 'BRIDGE_EXIT_NONZERO:boom')
})

test('the interpreter and the bridge are hashed before the run: bytes that are not the pinned ones never execute', async () => {
  const wrongBridge = new OpenvinoLandmarks0009Regressor({ ...config, bridgeSha256: 'a'.repeat(64) })
  await refusedWith(withMode('ok', () => wrongBridge.regress(request())), 'RUNTIME_HASH_MISMATCH')
  const wrongPython = new OpenvinoLandmarks0009Regressor({ ...config, pythonExecutableSha256: 'b'.repeat(64) })
  await refusedWith(withMode('ok', () => wrongPython.regress(request())), 'RUNTIME_HASH_MISMATCH')
})

test('a malformed request, relative paths or malformed hashes are refused before any process starts', async () => {
  assert.throws(() => new OpenvinoLandmarks0009Regressor({ ...config, bridgePath: 'bridge.py' }), /absolute/)
  assert.throws(() => new OpenvinoLandmarks0009Regressor({ ...config, bridgeSha256: 'nope' }), /hashes/)
  await refusedWith(regressor.regress({ ...request(), crops: [] }), 'REQUEST_INVALID')
  await refusedWith(regressor.regress({ ...request(), frames: [{ id: 'f', file: '../escape.png' }] }), 'FRAME_ENTRY_INVALID')
  await refusedWith(regressor.regress({ ...request(), framesDirectory: 'relative' }), 'REQUEST_INVALID')
  const aborted = new AbortController(); aborted.abort()
  await refusedWith(regressor.regress({ ...request(), signal: aborted.signal }), 'CANCELLED')
})

test('the landmark pixel veto turns each plausible tensor into a canvas-normalized zone, skips edge-touching boxes, and cleans its frame up', async () => {
  const calls = []
  const faces = { id: 'fake-faces', async detect() { return [{ x: 0.3, y: 0.05, width: 0.4, height: 0.9 }, { x: 0, y: 0.1, width: 0.3, height: 0.5 }] } }
  const fake = { async regress(input) {
    calls.push(input)
    return { producer: null, frames: [], crops: input.crops.map((crop) => ({ id: crop.id, status: 'ok', reason: null, cropRect: [0, 0, 1, 1], rawOutput: new Uint8Array(TENSOR), rawOutputSha256: sha256(TENSOR) })) }
  } }
  const veto = new LandmarkZonePixelVeto({ faces, regressor: fake, workRoot: root })
  assert.equal(veto.id, 'landmark-zones(fake-faces)')
  const rgb = new Uint8Array(64 * 36 * 3)
  const zones = await veto.detectZones({ width: 64, height: 36, rgb })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].crops.length, 1, 'the box touching the left edge is not a tight crop and is never sent')
  assert.equal(zones.length, 1)
  const zone = zones[0]
  assert.ok(zone.x > 0.3 && zone.x + zone.width < 0.7 && zone.y > 0.05 && zone.y + zone.height < 0.95)
  await assert.rejects(veto.detectZones({ width: 64, height: 36, rgb: new Uint8Array(10) }), /does not match/)
  // a regressor error entry, or an implausible tensor, yields no zone (the face-box veto, when wired, still covers that face)
  const failing = new LandmarkZonePixelVeto({ faces, workRoot: root, regressor: { async regress(input) {
    return { producer: null, frames: [], crops: input.crops.map((crop) => ({ id: crop.id, status: 'error', reason: 'X', cropRect: null, rawOutput: null, rawOutputSha256: null })) }
  } } })
  assert.deepEqual([...await failing.detectZones({ width: 64, height: 36, rgb })], [])
  const implausible = new LandmarkZonePixelVeto({ faces, workRoot: root, regressor: { async regress(input) {
    const bytes = tensorBytes([[0.7, 0.35], [0.3, 0.35], [0.5, 0.55], [0.35, 0.78], [0.65, 0.78]])
    return { producer: null, frames: [], crops: input.crops.map((crop) => ({ id: crop.id, status: 'ok', reason: null, cropRect: [0, 0, 1, 1], rawOutput: new Uint8Array(bytes), rawOutputSha256: sha256(bytes) })) }
  } } })
  assert.deepEqual([...await implausible.detectZones({ width: 64, height: 36, rgb })], [])
  const left = (await (await import('node:fs/promises')).readdir(root)).filter((name) => name.startsWith('apollo-landmark-veto-'))
  assert.deepEqual(left, [], 'no temp frame is left behind')
})
