// A short two-note chime when a customer's message arrives (our own sound, made in the browser).
// Off/on is remembered per browser. Browsers only play sound after the page has been clicked once.
const KEY = 'bb_sound';
let ctx = null;
let last = 0;

export const soundOn = () => localStorage.getItem(KEY) !== 'off';
export const setSoundOn = (on) => localStorage.setItem(KEY, on ? 'on' : 'off');

export function playIncoming() {
  if (!soundOn() || typeof window === 'undefined') return;
  const now = Date.now();
  if (now - last < 1500) return;          // several messages at once: one chime
  last = now;
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    ctx = ctx || new AC();
    if (ctx.state === 'suspended') ctx.resume();
    const t = ctx.currentTime;
    [[880, 0], [1320, 0.11]].forEach(([freq, delay]) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, t + delay);
      gain.gain.setValueAtTime(0.0001, t + delay);
      gain.gain.exponentialRampToValueAtTime(0.25, t + delay + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + delay + 0.18);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t + delay);
      osc.stop(t + delay + 0.2);
    });
  } catch { /* no sound available */ }
}
