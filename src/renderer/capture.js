let stream;
let recorder;
let finished;
let writes = Promise.resolve();
let failure;
let stopping = false;
let region = null;
let drawing;
let output;
let preview;

window.recordingFile.onRegion(area => { region = area; });

async function compose(cleanVideo) {
  preview = document.createElement('video');
  preview.muted = true;
  preview.srcObject = stream;
  await preview.play();
  const canvas = document.createElement('canvas');
  canvas.width = 1920;
  canvas.height = 1080;
  const ctx = canvas.getContext('2d', { alpha: false });
  const draw = () => {
    ctx.fillStyle = '#0d1727';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const area = cleanVideo ? region : { x: 0, y: 0, width: 1, height: 1 };
    if (area && preview.videoWidth && preview.videoHeight) {
      const x = Math.max(0, Math.min(1, area.x));
      const y = Math.max(0, Math.min(1, area.y));
      const width = Math.min(1 - x, area.width) * preview.videoWidth;
      const height = Math.min(1 - y, area.height) * preview.videoHeight;
      if (width > 0 && height > 0) {
        const scale = Math.min(canvas.width / width, canvas.height / height);
        const w = width * scale, h = height * scale;
        ctx.drawImage(preview, x * preview.videoWidth, y * preview.videoHeight, width, height,
          (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
      }
    } else {
      ctx.fillStyle = '#eef4fc';
      ctx.font = '32px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Ожидаю видео или демонстрацию лекции', canvas.width / 2, canvas.height / 2);
    }
  };
  draw();
  drawing = setInterval(draw, 1000 / 30);
  output = canvas.captureStream(30);
  for (const track of stream.getAudioTracks()) output.addTrack(track);
  return output;
}

function release() {
  clearInterval(drawing);
  output?.getTracks().forEach(track => track.stop());
  stream?.getTracks().forEach(track => track.stop());
  if (preview) { preview.pause(); preview.srcObject = null; }
}

function report(error) {
  if (failure) return;
  failure = error;
  window.recordingFile.failure(error.message).catch(() => {});
}

window.capture = {
  async start(cleanVideo = false) {
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 30, max: 30 }, width: { ideal: 1920 }, height: { ideal: 1080 } },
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
      const recording = await compose(cleanVideo);
      recorder = new MediaRecorder(recording, { mimeType, videoBitsPerSecond: 8_000_000, audioBitsPerSecond: 128_000 });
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
      release();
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
      release();
    }
  },
};
