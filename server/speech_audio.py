"""Lightweight playback conditioning for Kokoro mono PCM audio."""

from functools import lru_cache
import io
import wave

import numpy as np

PLAYBACK_LEAD_IN_MS = 120


def pcm_wav(samples, rate):
    pcm = np.rint(np.clip(samples, -1, 1) * 32767).astype("<i2")
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as output:
        output.setparams((1, 2, rate, 0, "NONE", "not compressed"))
        output.writeframes(pcm.tobytes())
    return buffer.getvalue()


def moving_average(samples, width):
    padded = np.pad(samples, width // 2, mode="edge")
    total = np.empty(padded.size + 1, dtype=np.float64)
    total[0] = 0
    np.cumsum(padded, dtype=np.float64, out=total[1:])
    return ((total[width:] - total[:-width]) / width).astype(np.float32)


@lru_cache(maxsize=4)
def presence_kernel(rate):
    positions = np.arange(-48, 49)
    low = 2 * 1500 / rate
    high = 2 * 4300 / rate
    band = high * np.sinc(high * positions) - low * np.sinc(low * positions)
    return (band * np.hanning(positions.size)).astype(np.float32)


def condition_samples(samples, rate):
    if not samples.size:
        return samples
    frame_size = max(1, rate // 100)  # 10 ms
    width = 2 * frame_size + 1
    # Remove Kokoro's slowly varying offset while retaining the voice fundamentals.
    samples = samples - moving_average(moving_average(samples, width), width)
    if rate >= 12000:
        # Gently lift consonant detail without boosting upper-band hiss.
        presence = np.convolve(np.pad(samples, 48, mode="edge"), presence_kernel(rate), mode="valid")
        samples += 0.38 * presence

    padding = (-samples.size) % frame_size
    frames = np.pad(samples, (0, padding)).reshape(-1, frame_size)
    rms = np.sqrt(np.mean(frames ** 2, axis=1))
    peak_rms = float(rms.max())
    voiced = rms[rms >= max(0.006, peak_rms * 0.10)]
    if not voiced.size:
        return samples * 0.22

    threshold = max(0.0015, peak_rms * 0.017)
    speech = np.flatnonzero(rms >= threshold)
    last = min(rms.size, speech[-1] + 6)
    samples = samples[:last * frame_size]

    # Attenuate sustained pauses, keeping the first syllable and short consonants intact.
    padded = np.pad(rms[:last], 4, mode="edge")
    local_rms = np.lib.stride_tricks.sliding_window_view(padded, 9).max(axis=1)
    quiet_gain = 0.17 + 0.83 * np.clip((local_rms - threshold * 0.5) / (threshold * 1.5), 0, 1)
    quiet_gain[:speech[0] + 16] = 1
    centers = (np.arange(quiet_gain.size) + 0.5) * frame_size
    samples *= np.interp(np.arange(samples.size), centers, quiet_gain)

    voice_rms = np.sqrt(np.mean(voiced ** 2))
    robust_peak = float(np.quantile(np.abs(samples), 0.995))
    samples *= min(5.0, 0.28 / voice_rms, 0.85 / max(0.001, robust_peak))
    # Soft limiting leaves headroom without flattening peaks.
    peak = np.abs(samples)
    hot = peak > 0.63
    samples[hot] = np.sign(samples[hot]) * (0.63 + 0.23 * np.tanh((peak[hot] - 0.63) / 0.23))

    edge = min(rate // 200, samples.size // 2)
    if edge:
        samples[-edge:] *= np.linspace(1, 0, edge, dtype=np.float32)
    return samples


def condition_wav(audio):
    with wave.open(io.BytesIO(audio), "rb") as source:
        if source.getnchannels() != 1 or source.getsampwidth() != 2:
            raise ValueError("Expected mono PCM16 speech")
        rate = source.getframerate()
        count = source.getnframes()
        pcm = np.frombuffer(source.readframes(count), dtype="<i2")
        if pcm.size != count or not count:
            raise ValueError("Incomplete speech WAV")
    samples = pcm.astype(np.float32) / 32767
    # Render a short silent buffer before speech so playback can start before the first word.
    lead_in = round(rate * PLAYBACK_LEAD_IN_MS / 1000)
    return pcm_wav(np.pad(condition_samples(samples, rate), (lead_in, 0)), rate)
