// Home page: the packet story's first screen sits under the end of the packs section, so
// "scroll" and its string show right under the packs. This keeps the packet from ever being
// drawn over the packs: the story only shows below the packs' last line, fading in just under
// it, and that edge moves up with the packs as they scroll away.
const packs = document.querySelector('.cmp-home');
const story = document.querySelector('.story-after-packs');
const stage = story && story.querySelector('.story-stage');
const last = packs && packs.querySelector('.cmp-disclaimer');
if (packs && stage && last) {
  const FADE = 120;
  let queued = false;
  const update = () => {
    queued = false;
    if (story.classList.contains('story-static')) { stage.style.removeProperty('mask-image'); stage.style.removeProperty('-webkit-mask-image'); return; }
    // nothing of the story shows above the packs' last line; it fades in over FADE px below it
    const edge = last.getBoundingClientRect().bottom + 10 - stage.getBoundingClientRect().top;
    const h = stage.offsetHeight;
    const m = edge > -FADE
      ? `linear-gradient(to bottom, transparent ${Math.min(edge, h).toFixed(1)}px, #000 ${Math.min(edge + FADE, h + FADE).toFixed(1)}px)`
      : 'none';
    stage.style.webkitMaskImage = m; stage.style.maskImage = m;
  };
  const ask = () => { if (!queued) { queued = true; requestAnimationFrame(update); } };
  addEventListener('scroll', ask, { passive: true });
  addEventListener('resize', ask);
  new ResizeObserver(ask).observe(packs);
  update();
}
