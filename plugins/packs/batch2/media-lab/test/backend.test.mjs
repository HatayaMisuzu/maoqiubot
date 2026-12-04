import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import { createMediaBackend } from '../src/backend.mjs'

const has = command => spawnSync(command, ['-version'], { stdio: 'ignore' }).status === 0
const mediaAvailable = has('ffmpeg') && has('ffprobe')
const workspaceTemp = tmpdir()

test('real ffmpeg probe and transcode with scope, overwrite, symlink, and cancellation checks', { skip: !mediaAvailable }, async t => {
  const root = mkdtempSync(join(workspaceTemp, 'media-lab-test-'))
  const inputRoot = join(root, 'input')
  const outputRoot = join(root, 'output')
  mkdirSync(inputRoot)
  mkdirSync(outputRoot)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const input = join(inputRoot, 'sample.wav')
  execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=900:duration=0.25', '-c:a', 'pcm_s16le', input])
  const backend = createMediaBackend({ inputRoot, outputRoot })

  const metadata = await backend.probe('sample.wav')
  assert.match(metadata.format, /wav/)
  assert.equal(metadata.streams[0].codec, 'pcm_s16le')

  const converted = await backend.transcode('sample.wav', 'sample.flac', { format: 'flac' })
  assert.ok(converted.bytes > 0)
  const outputMetadata = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_format', '-print_format', 'json', join(outputRoot, 'sample.flac')], { encoding: 'utf8' }))
  assert.match(outputMetadata.format.format_name, /flac/)
  await assert.rejects(backend.transcode('../sample.wav', 'bad.flac', { format: 'flac' }), error => error.code === 'INVALID_PATH')
  await assert.rejects(backend.transcode('sample.wav', '../bad.flac', { format: 'flac' }), error => error.code === 'INVALID_PATH')
  await assert.rejects(backend.transcode('sample.wav', 'sample.flac', { format: 'flac' }), error => error.code === 'OUTPUT_EXISTS')

  const outside = join(root, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'outside.wav'), 'outside')
  symlinkSync(outside, join(inputRoot, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(backend.probe('escape/outside.wav'), error => error.code === 'PATH_OUTSIDE_ROOT')

  const controller = new AbortController()
  controller.abort()
  await assert.rejects(backend.probe('sample.wav', { signal: controller.signal }), error => error.name === 'AbortError' || error.code === 'ABORT_ERR')
  assert.ok(existsSync(join(outputRoot, 'sample.flac')))
})

test('unsupported codecs and malformed options are rejected before execution', async t => {
  const root = mkdtempSync(join(workspaceTemp, 'media-lab-policy-'))
  const inputRoot = join(root, 'input')
  const outputRoot = join(root, 'output')
  mkdirSync(inputRoot)
  mkdirSync(outputRoot)
  writeFileSync(join(inputRoot, 'source.bin'), 'content')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const backend = createMediaBackend({ inputRoot, outputRoot })
  await assert.rejects(backend.transcode('source.bin', 'out.bin', { format: 'arbitrary' }), error => error.code === 'UNSUPPORTED_FORMAT')
  await assert.rejects(backend.resizeImage('source.bin', 'out.png', { width: 9000, height: 10 }), error => error.code === 'INVALID_DIMENSION')
})

test('real image resize and video frame extraction use fixed self-contained demuxers', { skip: !mediaAvailable }, async t => {
  const root = mkdtempSync(join(workspaceTemp, 'media-lab-visual-'))
  const inputRoot = join(root, 'input')
  const outputRoot = join(root, 'output')
  mkdirSync(inputRoot)
  mkdirSync(outputRoot)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=red:size=80x40', '-frames:v', '1', join(inputRoot, 'source.png')])
  execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:size=64x48:rate=5:duration=1', '-c:v', 'mpeg4', join(inputRoot, 'clip.mp4')])
  const backend = createMediaBackend({ inputRoot, outputRoot })
  await backend.resizeImage('source.png', 'resized.png', { width: 20, height: 20, fit: 'contain' })
  const resized = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-print_format', 'json', join(outputRoot, 'resized.png')], { encoding: 'utf8' }))
  assert.equal(resized.streams[0].width, 20)
  assert.equal(resized.streams[0].height, 10)
  await backend.extractFrame('clip.mp4', 'frame.png', { atSeconds: 0.4 })
  const frame = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-print_format', 'json', join(outputRoot, 'frame.png')], { encoding: 'utf8' }))
  assert.equal(frame.streams[0].width, 64)
  assert.equal(frame.streams[0].height, 48)
})

test('rejects real HLS inputs that reference an existing segment outside the selected root', { skip: !mediaAvailable }, async t => {
  const root = mkdtempSync(join(workspaceTemp, 'media-lab-hls-'))
  const inputRoot = join(root, 'input')
  const outputRoot = join(root, 'output')
  mkdirSync(inputRoot)
  mkdirSync(outputRoot)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=900:duration=1', '-c:a', 'aac', '-f', 'adts', join(root, 'outside.aac')])
  const playlist = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:1.0,\n../outside.aac\n#EXT-X-ENDLIST\n'
  writeFileSync(join(inputRoot, 'playlist.m3u8'), playlist)
  writeFileSync(join(inputRoot, 'disguised.mp3'), playlist)
  const backend = createMediaBackend({ inputRoot, outputRoot })
  await assert.rejects(backend.probe('playlist.m3u8'), error => error.code === 'UNSUPPORTED_INPUT')
  await assert.rejects(backend.transcode('playlist.m3u8', 'escaped.wav', { format: 'wav' }), error => error.code === 'UNSUPPORTED_INPUT')
  await assert.rejects(backend.probe('disguised.mp3'), error => error.code === 'MEDIA_COMMAND_FAILED')
  assert.equal(existsSync(join(outputRoot, 'escaped.wav')), false)
})

test('real image crops and fixed rotations preserve the expected pixels and reject out-of-bounds regions', { skip: !mediaAvailable }, async t => {
  const root = mkdtempSync(join(workspaceTemp, 'media-lab-image-edit-'))
  const inputRoot = join(root, 'input')
  const outputRoot = join(root, 'output')
  mkdirSync(inputRoot)
  mkdirSync(outputRoot)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const width = 6
  const height = 4
  const pixels = Buffer.alloc(width * height * 3)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 3
      pixels[offset] = x * 30
      pixels[offset + 1] = y * 50
    }
  }
  const ppm = join(root, 'fixture.ppm')
  writeFileSync(ppm, Buffer.concat([Buffer.from(`P6\n${width} ${height}\n255\n`), pixels]))
  execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-i', ppm, '-frames:v', '1', join(inputRoot, 'source.png')])
  const backend = createMediaBackend({ inputRoot, outputRoot })
  const decode = file => execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'])
  const originalPixel = (x, y) => pixels.subarray((y * width + x) * 3, (y * width + x) * 3 + 3)

  const crop = await backend.cropImage('source.png', 'cropped.png', { x: 1, y: 1, width: 3, height: 2 })
  assert.equal(crop.width, 3)
  assert.equal(crop.height, 2)
  const cropped = decode(join(outputRoot, 'cropped.png'))
  for (let y = 0; y < 2; y++) {
    for (let x = 0; x < 3; x++) assert.deepEqual(cropped.subarray((y * 3 + x) * 3, (y * 3 + x) * 3 + 3), originalPixel(x + 1, y + 1))
  }

  for (const degrees of [90, 180, 270]) {
    await backend.rotateImage('source.png', `rotated-${degrees}.png`, { degrees })
    const rotated = decode(join(outputRoot, `rotated-${degrees}.png`))
    const outWidth = degrees === 180 ? width : height
    const outHeight = degrees === 180 ? height : width
    assert.equal(rotated.length, outWidth * outHeight * 3)
    for (let y = 0; y < outHeight; y++) {
      for (let x = 0; x < outWidth; x++) {
        const [sourceX, sourceY] = degrees === 90 ? [y, height - 1 - x]
          : degrees === 180 ? [width - 1 - x, height - 1 - y] : [width - 1 - y, x]
        assert.deepEqual(rotated.subarray((y * outWidth + x) * 3, (y * outWidth + x) * 3 + 3), originalPixel(sourceX, sourceY))
      }
    }
  }
  await assert.rejects(backend.cropImage('source.png', 'outside.png', { x: 5, y: 0, width: 2, height: 2 }), error => error.code === 'CROP_OUTSIDE_IMAGE')
  await assert.rejects(backend.cropImage('source.png', 'negative.png', { x: -1, width: 2, height: 2 }), error => error.code === 'INVALID_OFFSET')
  await assert.rejects(backend.rotateImage('source.png', 'invalid.png', { degrees: 45 }), error => error.code === 'INVALID_ROTATION')
  await assert.rejects(backend.rotateImage('source.png', 'cropped.png', { degrees: 90 }), error => error.code === 'OUTPUT_EXISTS')
})

test('real audio clipping and concatenation preserve duration, order, and normalized audio format', { skip: !mediaAvailable }, async t => {
  const root = mkdtempSync(join(workspaceTemp, 'media-lab-audio-edit-'))
  const inputRoot = join(root, 'input')
  const outputRoot = join(root, 'output')
  mkdirSync(inputRoot)
  mkdirSync(outputRoot)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [file, frequency, duration, sampleRate] of [['first.wav', 440, 0.4, 16000], ['second.wav', 880, 0.3, 22050]])
    execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `sine=frequency=${frequency}:duration=${duration}:sample_rate=${sampleRate}`, '-c:a', 'pcm_s16le', join(inputRoot, file)])
  const backend = createMediaBackend({ inputRoot, outputRoot })
  const readInfo = file => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-print_format', 'json', file], { encoding: 'utf8' }))
  await backend.clip('first.wav', 'excerpt.wav', { startSeconds: 0.1, durationSeconds: 0.15, format: 'wav' })
  assert.ok(Math.abs(Number(readInfo(join(outputRoot, 'excerpt.wav')).format.duration) - 0.15) < 0.002)
  await backend.concatAudio(['first.wav', 'second.wav'], 'joined.wav', { format: 'wav' })
  const joined = readInfo(join(outputRoot, 'joined.wav'))
  assert.equal(joined.streams[0].sample_rate, '48000')
  assert.equal(joined.streams[0].channels, 2)
  assert.ok(Math.abs(Number(joined.format.duration) - 0.7) < 0.002)
  const pcm = execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-i', join(outputRoot, 'joined.wav'), '-ac', '1', '-ar', '48000', '-f', 's16le', 'pipe:1'])
  function frequency(startSeconds, durationSeconds) {
    const start = Math.round(startSeconds * 48000)
    const end = Math.round((startSeconds + durationSeconds) * 48000)
    let upwardCrossings = 0
    for (let sample = start + 1; sample < end; sample++) {
      if (pcm.readInt16LE((sample - 1) * 2) <= 0 && pcm.readInt16LE(sample * 2) > 0) upwardCrossings++
    }
    return upwardCrossings / durationSeconds
  }
  assert.ok(Math.abs(frequency(0.05, 0.2) - 440) < 10)
  assert.ok(Math.abs(frequency(0.45, 0.2) - 880) < 10)
  for (const format of ['flac', 'mp3']) {
    const result = await backend.concatAudio(['first.wav', 'second.wav'], `joined.${format}`, { format })
    assert.ok(result.bytes > 0)
    assert.match(readInfo(join(outputRoot, `joined.${format}`)).format.format_name, new RegExp(format))
  }
  await assert.rejects(backend.concatAudio([], 'empty.wav', { format: 'wav' }), error => error.code === 'INVALID_INPUT_COUNT')
  await assert.rejects(backend.concatAudio(Array(17).fill('first.wav'), 'too-many.wav', { format: 'wav' }), error => error.code === 'INVALID_INPUT_COUNT')
  await assert.rejects(backend.concatAudio(['../first.wav'], 'escape.wav', { format: 'wav' }), error => error.code === 'INVALID_PATH')
  await assert.rejects(backend.concatAudio(['first.wav'], 'joined.wav', { format: 'wav' }), error => error.code === 'OUTPUT_EXISTS')
  await assert.rejects(backend.clip('first.wav', 'negative.wav', { startSeconds: -1, durationSeconds: 1, format: 'wav' }), error => error.code === 'INVALID_TIMESTAMP')
  await assert.rejects(backend.clip('first.wav', 'zero.wav', { durationSeconds: 0, format: 'wav' }), error => error.code === 'INVALID_TIMESTAMP')
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(backend.concatAudio(['first.wav'], 'aborted.wav', { format: 'wav', signal: controller.signal }), error => error.name === 'AbortError' || error.code === 'ABORT_ERR')
})

test('AbortSignal stops an actual ffmpeg conversion after the output file has been opened', { skip: !mediaAvailable }, async t => {
  const root = mkdtempSync(join(workspaceTemp, 'media-lab-inflight-abort-'))
  const inputRoot = join(root, 'input')
  const outputRoot = join(root, 'output')
  mkdirSync(inputRoot)
  mkdirSync(outputRoot)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
    'testsrc2=size=640x360:rate=30:duration=20', '-c:v', 'mpeg4', '-q:v', '3', join(inputRoot, 'source.mp4')])
  const backend = createMediaBackend({ inputRoot, outputRoot })
  const controller = new AbortController()
  const target = join(outputRoot, 'cancelled.mp4')
  let settled = false
  const conversion = backend.transcode('source.mp4', 'cancelled.mp4', { format: 'mp4', signal: controller.signal })
  conversion.then(() => { settled = true }, () => { settled = true })
  const rejected = assert.rejects(conversion, error => error.name === 'AbortError' || error.code === 'ABORT_ERR')
  const deadline = Date.now() + 5000
  while (!existsSync(target) && !settled && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
  assert.equal(existsSync(target), true, 'FFmpeg should have opened its output before cancellation')
  assert.equal(settled, false, 'The conversion must still be running when cancellation is requested')
  controller.abort()
  await rejected
})

test('optional dependencies fail explicitly when unavailable', { skip: has('tesseract') || !mediaAvailable }, async t => {
  const root = mkdtempSync(join(workspaceTemp, 'media-lab-missing-'))
  const inputRoot = join(root, 'input')
  const outputRoot = join(root, 'output')
  const cacheDir = join(root, 'cache')
  mkdirSync(inputRoot)
  mkdirSync(outputRoot)
  mkdirSync(cacheDir)
  execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=white:size=64x64', '-frames:v', '1', join(inputRoot, 'image.png')])
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const backend = createMediaBackend({ inputRoot, outputRoot, cacheRoot: cacheDir })
  await assert.rejects(backend.ocr('image.png'), error => error.code === 'DEPENDENCY_MISSING')
  const hasWhisper = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', 'import faster_whisper'], { stdio: 'ignore' }).status === 0
  if (!hasWhisper && mediaAvailable) {
    execFileSync('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=900:duration=0.25', '-c:a', 'pcm_s16le', join(inputRoot, 'sample.wav')])
    await assert.rejects(backend.transcribe('sample.wav', { cacheDir }), error => error.code === 'DEPENDENCY_MISSING')
    assert.equal(readdirSync(outputRoot).some(name => name.startsWith('.media-asr-')), false)
  }
})

test('transcription cache writes require an explicit scoped cache root', async t => {
  const root = mkdtempSync(join(workspaceTemp, 'media-lab-cache-scope-'))
  const inputRoot = join(root, 'input')
  const outputRoot = join(root, 'output')
  const cacheRoot = join(root, 'authorized-cache')
  const outsideCache = join(root, 'outside-cache')
  for (const directory of [inputRoot, outputRoot, cacheRoot, outsideCache]) mkdirSync(directory)
  writeFileSync(join(inputRoot, 'sample.wav'), 'fixture')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const unscoped = createMediaBackend({ inputRoot, outputRoot })
  await assert.rejects(unscoped.transcribe('sample.wav', { cacheDir: cacheRoot }), error => error.code === 'CACHE_ROOT_REQUIRED')
  const scoped = createMediaBackend({ inputRoot, outputRoot, cacheRoot })
  await assert.rejects(scoped.transcribe('sample.wav', { cacheDir: outsideCache }), error => error.code === 'CACHE_OUTSIDE_ROOT')
  await assert.rejects(scoped.transcribe('sample.wav', { cacheDir: join(cacheRoot, 'missing') }), error => error.code === 'CACHE_INVALID')
})
