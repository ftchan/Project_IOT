import io
import unittest
import wave

import numpy as np

from server.speech_audio import PLAYBACK_LEAD_IN_MS, condition_samples, condition_wav, pcm_wav
from server.speech_synthesis import pronunciation_text


class SpeechAudioTests(unittest.TestCase):
    rate = 24000

    def test_quiet_voice_gains_level_and_noisy_pauses_get_quieter(self):
        time = np.arange(self.rate) / self.rate
        voiced = ((0.18 < time) & (time < 0.38)) | ((0.64 < time) & (time < 0.84))
        noise = 0.001 * np.sin(2 * np.pi * 9000 * time)
        samples = 0.025 + noise + voiced * 0.055 * np.sin(2 * np.pi * 180 * time)
        result = condition_samples(samples.astype(np.float32), self.rate)

        self.assertLess(len(result), int(self.rate * 0.93))
        self.assertLess(abs(result.mean()), 0.001)
        self.assertGreater(np.std(result[self.rate // 5:self.rate // 3]), 0.10)
        pause = result[int(self.rate * 0.49):int(self.rate * 0.55)]
        self.assertLess(np.std(pause), np.std(noise))
        self.assertEqual(result[-1], 0)

    def test_wav_keeps_a_weak_first_consonant_after_silent_lead_in(self):
        time = np.arange(self.rate) / self.rate
        first_consonant = (0.02 <= time) & (time < 0.08)
        voiced = (0.19 <= time) & (time < 0.35)
        samples = 0.0007 * first_consonant * np.sin(2 * np.pi * 3200 * time)
        samples += 0.18 * voiced * np.sin(2 * np.pi * 250 * time)
        with wave.open(io.BytesIO(condition_wav(pcm_wav(samples, self.rate))), "rb") as result:
            pcm = np.frombuffer(result.readframes(result.getnframes()), dtype="<i2")
        lead_in = round(self.rate * PLAYBACK_LEAD_IN_MS / 1000)
        self.assertFalse(np.any(pcm[:lead_in]))
        consonant = pcm[lead_in + int(0.025 * self.rate):lead_in + int(0.075 * self.rate)]
        self.assertGreater(np.std(consonant), 28)

    def test_loud_peaks_stay_below_full_scale(self):
        time = np.arange(self.rate) / self.rate
        samples = 0.08 * np.sin(2 * np.pi * 180 * time)
        samples[self.rate // 2] = 0.95
        audio = condition_wav(pcm_wav(samples, self.rate))
        with wave.open(io.BytesIO(audio), "rb") as result:
            self.assertEqual((result.getnchannels(), result.getsampwidth(), result.getframerate()), (1, 2, self.rate))
            pcm = np.frombuffer(result.readframes(result.getnframes()), dtype="<i2")
        self.assertLessEqual(abs(pcm).max(), int(0.86 * 32767) + 1)

    def test_conditioning_lifts_consonant_band_relative_to_fundamental(self):
        time = np.arange(self.rate) / self.rate
        fundamental = np.sin(2 * np.pi * 250 * time)
        consonant = np.sin(2 * np.pi * 2700 * time)
        samples = 0.05 * fundamental + 0.01 * consonant
        result = condition_samples(samples.astype(np.float32), self.rate)
        middle = slice(self.rate // 4, 3 * self.rate // 4)
        ratio = abs(np.dot(result[middle], consonant[middle]) / np.dot(result[middle], fundamental[middle]))
        self.assertGreater(ratio, 0.25)

    def test_workcell_initialisms_are_spoken_without_changing_plain_words(self):
        self.assertEqual(pronunciation_text("PLC点位、ABB六轴和TCP轨迹。RAPID 和 club 保持原样。"),
                         " P L C 点位、 A B B 六轴和 T C P 轨迹。RAPID 和 club 保持原样。")

    def test_silence_does_not_gain_level(self):
        samples = np.full(self.rate // 2, 0.025, dtype=np.float32)
        result = condition_samples(samples, self.rate)
        self.assertEqual(result.size, samples.size)
        self.assertLess(abs(result).max(), 1e-5)
