/**
 * voice.js - records a short voice clip for "Gemini listens" (owner, 21-Dec-2026).
 *
 * recordVoice(onFinished) starts the microphone and returns { stop }. Recording ends by itself after
 * VOICE_SILENCE_SECONDS of quiet once you have started speaking, after VOICE_MAX_SECONDS, or when stop() is called.
 * onFinished(wavBase64) then gets the clip as 16 kHz mono WAV in base64 text ('' if no speech was heard).
 *
 * Why WAV: Gemini understands it for certain, and at 16 kHz a 10-second clip is only ~320 KB.
 * The phone's echo cancelling and noise suppression are switched on, which helps in noisy places.
 */

const VOICE_SAMPLE_RATE = 16000;   // samples per second sent to Gemini (speech needs no more)
const VOICE_MAX_SECONDS = 20;      // stop after this long, whatever happens
const VOICE_SILENCE_SECONDS = 1.5; // stop after this much quiet, once speech has started
const VOICE_SPEECH_LEVEL = 0.02;   // loudness (0-1) counted as speech rather than background

/**
 * Must be called straight from a tap (iPhone only allows sound recording to start from a tap).
 * Returns a Promise of { stop } - rejected if the microphone is not allowed.
 */
function recordVoice(onFinished) {
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  const context = new AudioContextClass(); // created inside the tap, as the iPhone requires
  const constraints = { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } };

  return navigator.mediaDevices.getUserMedia(constraints).then(function (stream) {
    context.resume();
    const source = context.createMediaStreamSource(stream);
    const processor = context.createScriptProcessor(4096, 1, 1);
    const pieces = [];
    const startedAt = Date.now();
    let heardSpeech = false;
    let quietSince = null;
    let finished = false;

    processor.onaudioprocess = function (event) {
      if (finished) return;
      const samples = event.inputBuffer.getChannelData(0);
      pieces.push(new Float32Array(samples));

      const now = Date.now();
      if (loudness(samples) > VOICE_SPEECH_LEVEL) { heardSpeech = true; quietSince = null; }
      else if (heardSpeech && quietSince === null) quietSince = now;

      const quietLongEnough = heardSpeech && quietSince !== null && now - quietSince > VOICE_SILENCE_SECONDS * 1000;
      if (quietLongEnough || now - startedAt > VOICE_MAX_SECONDS * 1000) stop();
    };
    source.connect(processor);
    processor.connect(context.destination);

    function stop() {
      if (finished) return;
      finished = true;
      processor.disconnect();
      source.disconnect();
      stream.getTracks().forEach(function (track) { track.stop(); }); // the microphone light goes off
      const recordedRate = context.sampleRate;
      context.close();
      onFinished(heardSpeech ? wavBase64(downsample(joinPieces(pieces), recordedRate, VOICE_SAMPLE_RATE), VOICE_SAMPLE_RATE) : '');
    }
    return { stop: stop };
  });
}

/** Average loudness of some samples (root mean square), 0 = silence. */
function loudness(samples) {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}

function joinPieces(pieces) {
  const total = pieces.reduce(function (n, piece) { return n + piece.length; }, 0);
  const all = new Float32Array(total);
  let offset = 0;
  pieces.forEach(function (piece) { all.set(piece, offset); offset += piece.length; });
  return all;
}

/** Phones record at 44.1 or 48 kHz; keep every n-th sample (averaged) to get 16 kHz. */
function downsample(samples, fromRate, toRate) {
  if (fromRate === toRate) return samples;
  const ratio = fromRate / toRate;
  const result = new Float32Array(Math.floor(samples.length / ratio));
  for (let i = 0; i < result.length; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(samples.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = start; j < end; j++) sum += samples[j];
    result[i] = sum / Math.max(1, end - start);
  }
  return result;
}

/** 16-bit mono WAV file of the samples, as base64 text. */
function wavBase64(samples, rate) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const writeText = function (offset, text) { for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i)); };
  writeText(0, 'RIFF'); view.setUint32(4, 36 + samples.length * 2, true); writeText(8, 'WAVE');
  writeText(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  writeText(36, 'data'); view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const clipped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, clipped < 0 ? clipped * 0x8000 : clipped * 0x7fff, true);
  }
  // Base64 in slices, so very long clips do not overflow the browser.
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
