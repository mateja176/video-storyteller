function makeAudioFixture() {
  const sampleRate = 8000;
  const duration = 15;
  const sampleBytes = sampleRate * duration * 2;
  const wav = Buffer.alloc(44 + sampleBytes);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(sampleBytes, 40);
  for (let sample = 0; sample < sampleRate * duration; sample += 1) {
    const amplitude =
      1200 * Math.sin((2 * Math.PI * 440 * sample) / sampleRate);
    wav.writeInt16LE(Math.round(amplitude), 44 + sample * 2);
  }
  return { duration, wav };
}

module.exports = { makeAudioFixture };
