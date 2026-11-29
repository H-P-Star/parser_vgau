window.startDemo = async () => {
  const audio = new AudioContext();
  const tone = audio.createOscillator();
  tone.frequency.value = 440;
  const gain = new GainNode(audio, { gain: 0.1 });
  tone.connect(gain).connect(audio.destination);
  tone.start();
  await audio.resume();

  const ctx = document.querySelector('canvas').getContext('2d');
  let frame = 0;
  setInterval(() => {
    ctx.fillStyle = 'navy';
    ctx.fillRect(0, 0, 800, 500);
    ctx.fillStyle = 'orange';
    ctx.fillRect(frame++ * 6 % 720, 50, 75, 80);
    ctx.font = '40px sans-serif';
    ctx.fillText('Lecture Recorder', 40, 250);
  }, 40);
};
