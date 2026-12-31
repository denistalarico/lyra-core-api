import { measureAudioSeconds } from './audio-duration';

/** Silent 16-bit mono PCM at 8 kHz. */
function wav(seconds: number): Buffer {
  const data = 8_000 * 2 * seconds;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(8_000, 24);
  header.writeUInt32LE(16_000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data, 40);
  return Buffer.concat([header, Buffer.alloc(data)]);
}

describe('measureAudioSeconds', () => {
  it('measures the decoded duration', async () => {
    expect(await measureAudioSeconds(wav(3), 'audio/wav')).toBeCloseTo(3, 1);
  });
  it('gives up on unreadable bytes and unknown types instead of guessing', async () => {
    expect(
      await measureAudioSeconds(Buffer.from('not audio'), 'audio/ogg'),
    ).toBeUndefined();
    expect(await measureAudioSeconds(wav(1), 'video/mp4')).toBeUndefined();
  });
  it('does not follow a playlist disguised as audio', async () => {
    const playlist = Buffer.from(
      '#EXTM3U\n#EXTINF:1,\nfile:///etc/hostname\n#EXT-X-ENDLIST\n',
    );
    expect(await measureAudioSeconds(playlist, 'audio/mpeg')).toBeUndefined();
  });
});
