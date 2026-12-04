import { execFile as execFileCallback } from 'node:child_process'
import { lstatSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFile = promisify(execFileCallback)
const whisperRunner = fileURLToPath(new URL('./faster_whisper_runner.py', import.meta.url))
// Never let file content select a playlist, manifest, device, or network demuxer.
const inputDemuxers = new Map([
  ['.wav', 'wav'], ['.flac', 'flac'], ['.mp3', 'mp3'], ['.aac', 'aac'], ['.ogg', 'ogg'],
  ['.mp4', 'mov'], ['.m4a', 'mov'], ['.mov', 'mov'], ['.mkv', 'matroska'], ['.webm', 'matroska'],
  ['.png', 'png_pipe'], ['.jpg', 'jpeg_pipe'], ['.jpeg', 'jpeg_pipe'], ['.webp', 'webp_pipe'],
  ['.tif', 'tiff_pipe'], ['.tiff', 'tiff_pipe'], ['.bmp', 'bmp_pipe'], ['.gif', 'gif']
])
const formats = new Map([
  ['wav', ['-c:a', 'pcm_s16le']], ['flac', ['-c:a', 'flac']],
  ['mp3', ['-c:a', 'libmp3lame', '-q:a', '4']],
  ['mp4', ['-c:v', 'libx264', '-preset', 'medium', '-crf', '23', '-c:a', 'aac']],
  ['webm', ['-c:v', 'libvpx-vp9', '-crf', '32', '-b:v', '0', '-c:a', 'libopus']],
  ['png', ['-frames:v', '1']], ['jpg', ['-frames:v', '1', '-q:v', '3']],
  ['webp', ['-frames:v', '1', '-c:v', 'libwebp', '-quality', '82']]
])
const imageExtensions = new Set(['.png', '.jpg', '.jpeg', '.webp', '.tif', '.tiff', '.bmp', '.gif'])
const audioOutputFormats = new Set(['wav', 'flac', 'mp3'])

export class MediaBackendError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'MediaBackendError'
    this.code = code
  }
}

function isWithin(root, target) {
  const rel = relative(root, target)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

function relativePath(value) {
  if (typeof value !== 'string' || value.length === 0 || isAbsolute(value) || value.includes('\0')) {
    throw new MediaBackendError('INVALID_PATH', 'Use a non-empty relative path inside the selected workspace.')
  }
  const normalized = value.replaceAll('\\', '/')
  if (normalized.split('/').some(part => part === '..' || part === '.')) {
    throw new MediaBackendError('INVALID_PATH', 'Dot segments are not allowed in media paths.')
  }
  return normalized
}

function createRoots({ inputRoot, outputRoot }) {
  if (!inputRoot || !outputRoot) throw new MediaBackendError('ROOT_REQUIRED', 'Input and output workspace roots are required.')
  const input = realpathSync(inputRoot)
  const output = realpathSync(outputRoot)
  if (!statSync(input).isDirectory() || !statSync(output).isDirectory()) {
    throw new MediaBackendError('ROOT_INVALID', 'Workspace roots must be existing directories.')
  }
  return { input, output }
}

function resolveInput(root, value, maxBytes) {
  const target = realpathSync(join(root, relativePath(value)))
  if (!isWithin(root, target)) throw new MediaBackendError('PATH_OUTSIDE_ROOT', 'The input resolves outside the authorized workspace.')
  const stats = statSync(target)
  if (!stats.isFile()) throw new MediaBackendError('INPUT_NOT_FILE', 'The selected input must be a regular file.')
  if (stats.size > maxBytes) throw new MediaBackendError('INPUT_TOO_LARGE', `Input exceeds the ${maxBytes} byte limit.`)
  return target
}

function safeInputArgs(source) {
  const demuxer = inputDemuxers.get(extname(source).toLowerCase())
  if (!demuxer) throw new MediaBackendError('UNSUPPORTED_INPUT', 'Only the documented self-contained media formats are allowed; playlists and manifests are not supported.')
  return ['-protocol_whitelist', 'file', '-f', demuxer,
    ...(demuxer === 'mov' ? ['-enable_drefs', '0', '-use_absolute_path', '0'] : []), '-i', source]
}

function resolveNewOutput(root, value) {
  const requested = resolve(root, relativePath(value))
  if (!isWithin(root, requested)) throw new MediaBackendError('PATH_OUTSIDE_ROOT', 'The output resolves outside the authorized workspace.')
  const parent = realpathSync(dirname(requested))
  if (!isWithin(root, parent)) throw new MediaBackendError('PATH_OUTSIDE_ROOT', 'The output directory resolves outside the authorized workspace.')
  const target = join(parent, basename(requested))
  try {
    lstatSync(target)
    throw new MediaBackendError('OUTPUT_EXISTS', 'Refusing to replace an existing media file or symlink.')
  } catch (error) {
    if (error instanceof MediaBackendError) throw error
    if (error?.code !== 'ENOENT') throw error
  }
  return target
}

async function run(executable, args, { signal, timeoutMs = 120_000, maxOutputBytes = 2_000_000 } = {}) {
  signal?.throwIfAborted()
  const operation = execFile(executable, args, {
    encoding: 'utf8', windowsHide: true, signal, timeout: timeoutMs, maxBuffer: maxOutputBytes
  })
  const closed = new Promise(resolve => operation.child.once('close', resolve))
  try {
    return await operation
  } catch (error) {
    if (error?.code === 'ENOENT') throw new MediaBackendError('DEPENDENCY_MISSING', `${executable} is not installed or is not on PATH.`, { cause: error })
    if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') throw error
    if (error?.code === 'ETIMEDOUT') throw new MediaBackendError('TIMEOUT', `${executable} exceeded the operation time limit.`, { cause: error })
    if (String(error?.stderr ?? '').includes('DEPENDENCY_MISSING:')) {
      throw new MediaBackendError('DEPENDENCY_MISSING', 'faster-whisper is not installed in the selected Python environment.', { cause: error })
    }
    const stderr = String(error?.stderr ?? '').slice(-1200)
    throw new MediaBackendError('MEDIA_COMMAND_FAILED', stderr || `${executable} failed with exit code ${error?.code ?? 'unknown'}.`, { cause: error })
  } finally { await closed }
}

function positiveDimension(value, name) {
  if (!Number.isInteger(value) || value < 1 || value > 8192) {
    throw new MediaBackendError('INVALID_DIMENSION', `${name} must be an integer from 1 through 8192.`)
  }
  return value
}

function pixelOffset(value, name) {
  if (!Number.isInteger(value) || value < 0 || value > 8191)
    throw new MediaBackendError('INVALID_OFFSET', `${name} must be an integer from 0 through 8191.`)
  return value
}

function timeSeconds(value, name, allowZero = false) {
  if (!Number.isFinite(value) || value < (allowZero ? 0 : Number.MIN_VALUE) || value > 604800)
    throw new MediaBackendError('INVALID_TIMESTAMP', `${name} must be ${allowZero ? 'zero or a positive' : 'a positive'} number of seconds no greater than 604800.`)
  return value
}

function imageOutput(target) {
  if (!['.png', '.jpg', '.webp'].includes(extname(target).toLowerCase()))
    throw new MediaBackendError('UNSUPPORTED_FORMAT', 'Image output must use png, jpg, or webp.')
}

export function createMediaBackend({ inputRoot, outputRoot, cacheRoot, ffmpeg = 'ffmpeg', ffprobe = 'ffprobe', tesseract = 'tesseract', python = process.platform === 'win32' ? 'python' : 'python3', maxInputBytes = 512 * 1024 * 1024 } = {}) {
  const roots = createRoots({ inputRoot, outputRoot })
  let authorizedCacheRoot = null
  if (cacheRoot) {
    try {
      authorizedCacheRoot = realpathSync(cacheRoot)
      if (!statSync(authorizedCacheRoot).isDirectory()) throw new Error('not a directory')
    } catch (error) {
      throw new MediaBackendError('CACHE_ROOT_INVALID', 'The model cache authorization root must be an existing directory.', { cause: error })
    }
  }
  if (!Number.isSafeInteger(maxInputBytes) || maxInputBytes < 1) throw new MediaBackendError('INVALID_LIMIT', 'maxInputBytes must be a positive integer.')

  function resolveImage(input) {
    const source = resolveInput(roots.input, input, maxInputBytes)
    if (!imageExtensions.has(extname(source).toLowerCase()))
      throw new MediaBackendError('UNSUPPORTED_INPUT', 'Choose a supported self-contained image file.')
    return source
  }

  async function imageDimensions(source, { signal, timeoutMs }) {
    const { stdout } = await run(ffprobe, ['-v', 'error', ...safeInputArgs(source), '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height', '-print_format', 'json'], { signal, timeoutMs })
    let dimensions
    try { dimensions = JSON.parse(stdout).streams?.[0] } catch (error) {
      throw new MediaBackendError('INVALID_PROBE_RESULT', 'ffprobe returned invalid image dimensions.', { cause: error })
    }
    if (!Number.isInteger(dimensions?.width) || !Number.isInteger(dimensions?.height))
      throw new MediaBackendError('INVALID_PROBE_RESULT', 'The selected image has no valid dimensions.')
    return dimensions
  }

  return Object.freeze({
    async probe(input, { signal } = {}) {
      const source = resolveInput(roots.input, input, maxInputBytes)
      const { stdout } = await run(ffprobe, ['-v', 'error', ...safeInputArgs(source), '-show_format', '-show_streams', '-print_format', 'json'], { signal })
      let parsed
      try { parsed = JSON.parse(stdout) } catch (error) {
        throw new MediaBackendError('INVALID_PROBE_RESULT', 'ffprobe returned invalid JSON.', { cause: error })
      }
      return {
        format: parsed.format?.format_name ?? null,
        durationSeconds: Number.isFinite(Number(parsed.format?.duration)) ? Number(parsed.format.duration) : null,
        sizeBytes: Number.isFinite(Number(parsed.format?.size)) ? Number(parsed.format.size) : null,
        streams: Array.isArray(parsed.streams) ? parsed.streams.map(stream => ({
          type: stream.codec_type ?? null, codec: stream.codec_name ?? null,
          width: Number.isInteger(stream.width) ? stream.width : undefined,
          height: Number.isInteger(stream.height) ? stream.height : undefined,
          sampleRate: stream.sample_rate ? Number(stream.sample_rate) : undefined,
          channels: Number.isInteger(stream.channels) ? stream.channels : undefined
        })) : []
      }
    },

    async transcode(input, output, { format, signal, timeoutMs } = {}) {
      const source = resolveInput(roots.input, input, maxInputBytes)
      const target = resolveNewOutput(roots.output, output)
      const extension = target.split('.').pop()?.toLowerCase()
      const options = formats.get(format)
      if (!options || extension !== format) throw new MediaBackendError('UNSUPPORTED_FORMAT', 'Choose a supported format and use the same output extension.')
      await run(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-n', ...safeInputArgs(source), ...options, target], { signal, timeoutMs })
      return { output: output.replaceAll('\\', '/'), bytes: statSync(target).size, format }
    },

    async resizeImage(input, output, { width, height, fit = 'contain', signal, timeoutMs } = {}) {
      const source = resolveInput(roots.input, input, maxInputBytes)
      const target = resolveNewOutput(roots.output, output)
      const extension = target.split('.').pop()?.toLowerCase()
      if (!['png', 'jpg', 'webp'].includes(extension)) throw new MediaBackendError('UNSUPPORTED_FORMAT', 'Resized images must use png, jpg, or webp output.')
      width = positiveDimension(width, 'width')
      height = positiveDimension(height, 'height')
      if (!['contain', 'cover'].includes(fit)) throw new MediaBackendError('INVALID_FIT', 'fit must be contain or cover.')
      const scale = fit === 'contain'
        ? `scale=${width}:${height}:force_original_aspect_ratio=decrease`
        : `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height}`
      await run(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-n', ...safeInputArgs(source), '-vf', scale, '-frames:v', '1', target], { signal, timeoutMs })
      return { output: output.replaceAll('\\', '/'), bytes: statSync(target).size }
    },

    async cropImage(input, output, { x = 0, y = 0, width, height, signal, timeoutMs } = {}) {
      const source = resolveImage(input)
      const target = resolveNewOutput(roots.output, output)
      imageOutput(target)
      x = pixelOffset(x, 'x')
      y = pixelOffset(y, 'y')
      width = positiveDimension(width, 'width')
      height = positiveDimension(height, 'height')
      const dimensions = await imageDimensions(source, { signal, timeoutMs })
      if (x + width > dimensions.width || y + height > dimensions.height)
        throw new MediaBackendError('CROP_OUTSIDE_IMAGE', 'The selected crop must fit entirely inside the source image.')
      await run(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-n', ...safeInputArgs(source),
        '-vf', `crop=${width}:${height}:${x}:${y}:exact=1`, '-frames:v', '1', target], { signal, timeoutMs })
      return { output: output.replaceAll('\\', '/'), bytes: statSync(target).size, width, height }
    },

    async rotateImage(input, output, { degrees, signal, timeoutMs } = {}) {
      const source = resolveImage(input)
      const target = resolveNewOutput(roots.output, output)
      imageOutput(target)
      const filter = new Map([[90, 'transpose=clock'], [180, 'hflip,vflip'], [270, 'transpose=cclock']]).get(degrees)
      if (!filter) throw new MediaBackendError('INVALID_ROTATION', 'Rotation must be exactly 90, 180, or 270 degrees clockwise.')
      await run(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-n', ...safeInputArgs(source),
        '-vf', filter, '-frames:v', '1', target], { signal, timeoutMs })
      return { output: output.replaceAll('\\', '/'), bytes: statSync(target).size, degrees }
    },

    async clip(input, output, { startSeconds = 0, durationSeconds, format, signal, timeoutMs } = {}) {
      const source = resolveInput(roots.input, input, maxInputBytes)
      const target = resolveNewOutput(roots.output, output)
      const extension = extname(target).slice(1).toLowerCase()
      const options = formats.get(format)
      if (!['wav', 'flac', 'mp3', 'mp4', 'webm'].includes(format) || !options || extension !== format)
        throw new MediaBackendError('UNSUPPORTED_FORMAT', 'Clip output must match an explicit wav, flac, mp3, mp4, or webm format.')
      startSeconds = timeSeconds(startSeconds, 'startSeconds', true)
      durationSeconds = timeSeconds(durationSeconds, 'durationSeconds')
      const streams = audioOutputFormats.has(format)
        ? ['-map', '0:a:0', '-vn', '-sn', '-dn']
        : ['-map', '0:v:0?', '-map', '0:a:0?', '-sn', '-dn']
      await run(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-n', ...safeInputArgs(source),
        '-ss', String(startSeconds), '-t', String(durationSeconds), ...streams, ...options, target], { signal, timeoutMs })
      return { output: output.replaceAll('\\', '/'), bytes: statSync(target).size, format, startSeconds, durationSeconds }
    },

    async concatAudio(inputs, output, { format, signal, timeoutMs } = {}) {
      if (!Array.isArray(inputs) || inputs.length < 1 || inputs.length > 16)
        throw new MediaBackendError('INVALID_INPUT_COUNT', 'Audio concatenation requires 1 through 16 explicitly selected input files.')
      const sources = inputs.map(input => resolveInput(roots.input, input, maxInputBytes))
      const target = resolveNewOutput(roots.output, output)
      if (!audioOutputFormats.has(format) || extname(target).slice(1).toLowerCase() !== format)
        throw new MediaBackendError('UNSUPPORTED_FORMAT', 'Audio concatenation output must match an explicit wav, flac, or mp3 format.')
      const filters = sources.map((_source, index) => `[${index}:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS[a${index}]`)
      filters.push(sources.map((_source, index) => `[a${index}]`).join('') + `concat=n=${sources.length}:v=0:a=1[aout]`)
      await run(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-n', ...sources.flatMap(safeInputArgs),
        '-filter_complex', filters.join(';'), '-map', '[aout]', '-vn', '-sn', '-dn', ...formats.get(format), target], { signal, timeoutMs })
      return { output: output.replaceAll('\\', '/'), bytes: statSync(target).size, format, inputCount: sources.length, sampleRate: 48000, channels: 2 }
    },

    async extractFrame(input, output, { atSeconds = 0, signal, timeoutMs } = {}) {
      const source = resolveInput(roots.input, input, maxInputBytes)
      const target = resolveNewOutput(roots.output, output)
      const extension = target.split('.').pop()?.toLowerCase()
      if (!['png', 'jpg', 'webp'].includes(extension)) throw new MediaBackendError('UNSUPPORTED_FORMAT', 'Frame output must be png, jpg, or webp.')
      if (!Number.isFinite(atSeconds) || atSeconds < 0 || atSeconds > 604800) throw new MediaBackendError('INVALID_TIMESTAMP', 'Frame timestamp must be from 0 to 604800 seconds.')
      await run(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-n', '-ss', String(atSeconds), ...safeInputArgs(source), '-frames:v', '1', target], { signal, timeoutMs })
      return { output: output.replaceAll('\\', '/'), bytes: statSync(target).size }
    },

    async ocr(input, { language = 'eng', signal, timeoutMs } = {}) {
      const source = resolveInput(roots.input, input, maxInputBytes)
      if (!['.png', '.jpg', '.jpeg', '.webp', '.tif', '.tiff', '.bmp', '.gif'].includes(extname(source).toLowerCase()))
        throw new MediaBackendError('UNSUPPORTED_INPUT', 'OCR accepts only supported self-contained image files.')
      if (typeof language !== 'string' || !/^[a-z0-9_+]{2,40}$/i.test(language)) throw new MediaBackendError('INVALID_LANGUAGE', 'Use installed Tesseract language codes only.')
      const stage = mkdtempSync(join(roots.output, '.media-ocr-'))
      try {
        // Tesseract may interpret a text input as an image-file list. Normalize
        // first so user content cannot make the OCR engine open other paths.
        const normalized = join(stage, 'input.png')
        await run(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-n', ...safeInputArgs(source), '-frames:v', '1', normalized], { signal, timeoutMs })
        const { stdout } = await run(tesseract, [normalized, 'stdout', '-l', language], { signal, timeoutMs, maxOutputBytes: 1_000_000 })
        return { text: stdout.slice(0, 7500), engine: 'tesseract', language }
      } finally {
        rmSync(stage, { recursive: true, force: true })
      }
    },

    async transcribe(input, { model = 'small', language = 'auto', cacheDir, signal, timeoutMs = 3_600_000 } = {}) {
      const source = resolveInput(roots.input, input, maxInputBytes)
      if (!['tiny', 'base', 'small', 'medium', 'large-v3'].includes(model)) throw new MediaBackendError('INVALID_MODEL', 'Choose a supported faster-whisper model size.')
      if (language !== 'auto' && (typeof language !== 'string' || !/^[a-z]{2,3}$/i.test(language))) throw new MediaBackendError('INVALID_LANGUAGE', 'Use a two or three letter language code or auto.')
      if (!authorizedCacheRoot) throw new MediaBackendError('CACHE_ROOT_REQUIRED', 'Configure the explicitly authorized model cache root before transcription.')
      if (!cacheDir) throw new MediaBackendError('CACHE_REQUIRED', 'Provide an existing model cache directory inside the authorized cache root.')
      let cache
      try {
        cache = realpathSync(cacheDir)
        if (!statSync(cache).isDirectory()) throw new Error('not a directory')
      } catch (error) {
        throw new MediaBackendError('CACHE_INVALID', 'The model cache must be an existing directory.', { cause: error })
      }
      if (!isWithin(authorizedCacheRoot, cache)) throw new MediaBackendError('CACHE_OUTSIDE_ROOT', 'The model cache resolves outside the authorized cache root.')
      const inputArgs = safeInputArgs(source)
      const stage = mkdtempSync(join(roots.output, '.media-asr-'))
      let stdout
      try {
        const normalized = join(stage, 'input.wav')
        await run(ffmpeg, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-n', ...inputArgs,
          '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', normalized], { signal, timeoutMs })
        ;({ stdout } = await run(python, ['-I', '-B', whisperRunner, '--input', normalized, '--model', model, '--language', language, '--cache-dir', cache], { signal, timeoutMs, maxOutputBytes: 2_000_000 }))
      } finally {
        rmSync(stage, { recursive: true, force: true })
      }
      let parsed
      try { parsed = JSON.parse(stdout) } catch (error) {
        throw new MediaBackendError('INVALID_ASR_RESULT', 'faster-whisper adapter returned invalid JSON.', { cause: error })
      }
      if (typeof parsed.text !== 'string') throw new MediaBackendError('INVALID_ASR_RESULT', 'faster-whisper adapter omitted transcript text.')
      return { text: parsed.text.slice(0, 100_000), language: parsed.language ?? language, engine: 'faster-whisper', model }
    }
  })
}
