// Home page: the packet story's first screen sits under the end of the packs section, so
// "scroll" and its string show right under the packs. Two jobs:
// 1. "scroll" stays glued just under the packs' last line at every scroll position, on any
//    window size. It never sits lower than its usual spot at the bottom of the screen, so a
//    short packs section or a pinned story screen can't leave an empty band above it. The
//    string hangs from it (story.js reads its position each frame), so it moves with it.
// 2. The packet is never drawn over the packs: the 3D canvas only shows below the packs' last
//    line, fading in over the few pixels between that line and where the string starts.
const packs = document.querySelector('.cmp-home');
const story = document.querySelector('.story-after-packs');
const stage = story && story.querySelector('.story-stage');
const canvas = stage && stage.querySelector('.story-canvas');
const hint = stage && stage.querySelector('.story-hint');
const last = packs && packs.querySelector('.cmp-disclaimer');
if (packs && stage && last) {
  const GAP = 36;   // space between the packs' last line and "scroll"
  const FADE = 48;  // the canvas goes from hidden to fully shown over this many px under that line
  let shift = 0, queued = false;
  const setMask = (el, m) => { el.style.webkitMaskImage = m; el.style.maskImage = m; };
  const update = () => {
    queued = false;
    if (story.classList.contains('story-static')) {
      if (hint) hint.style.removeProperty('transform');
      setMask(stage, ''); if (canvas) setMask(canvas, '');
      return;
    }
    const lineBottom = last.getBoundingClientRect().bottom;
    if (hint) {
      const natural = hint.getBoundingClientRect().top - shift;   // where CSS puts it
      shift = Math.min(0, lineBottom + GAP - natural);
      hint.style.transform = shift ? `translateY(${shift.toFixed(1)}px)` : '';
    }
    const target = canvas || stage;
    const edge = lineBottom + 10 - target.getBoundingClientRect().top;
    const h = target.offsetHeight;
    const m = edge > -FADE
      ? `linear-gradient(to bottom, transparent ${Math.min(edge, h).toFixed(1)}px, #000 ${Math.min(edge + FADE, h + FADE).toFixed(1)}px)`
      : 'none';
    setMask(target, m);
  };
  const ask = () => { if (!queued) { queued = true; requestAnimationFrame(update); } };
  addEventListener('scroll', ask, { passive: true });
  addEventListener('resize', ask);
  new ResizeObserver(ask).observe(packs);
  update();
}
