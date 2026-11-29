let stream;
let recorder;
let finished;
let writes = Promise.resolve();
let failure;
let stopping = false;

function report(error) {
  if (failure) return;
  failure = error;
  window.recordingFile.failure(error.message).catch(() => {});
}

window.capture = {
  async start() {
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 24, max: 30 }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: true,
      });
      if (!stream.getVideoTracks().length || !stream.getAudioTracks().length) {
        throw new Error('Chromium не получил видео и звук вкладки.');
      }
      for (const track of stream.getTracks()) {
        track.addEventListener('ended', () => {
          if (!stopping) report(new Error('Поток вкладки прервался.'));
        });
      }
      const mimeType = ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus', 'video/webm']
        .find(type => MediaRecorder.isTypeSupported(type));
      if (!mimeType) throw new Error('Chromium не поддерживает запись WebM.');
      recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 2_500_000, audioBitsPerSecond: 96_000 });
      finished = new Promise(resolve => recorder.addEventListener('stop', resolve, { once: true }));
      recorder.addEventListener('dataavailable', event => {
        if (!event.data.size || failure) return;
        writes = writes.then(async () => {
          if (!failure) await window.recordingFile.write(await event.data.arrayBuffer());
        }).catch(report);
      });
      recorder.addEventListener('error', event => report(event.error || new Error('Не удалось записать поток.')));
      recorder.start(2000);
      return recorder.mimeType;
    } catch (error) {
      stream?.getTracks().forEach(track => track.stop());
      throw error;
    }
  },

  async stop() {
    stopping = true;
    try {
      if (recorder && recorder.state !== 'inactive') recorder.stop();
      await finished;
      await writes;
      if (failure) throw failure;
    } finally {
      stream?.getTracks().forEach(track => track.stop());
    }
  },
};
