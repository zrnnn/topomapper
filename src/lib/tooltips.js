export function attachTooltips(bubble) {
  const lifetime = new AbortController();
  const options = {signal:lifetime.signal};
  let anchor, showTimer, leaveTimer;

  function target(node) {
    const control = node instanceof Element ? node.closest('[data-tooltip]') : null;
    return control?.matches('select, input[type=color], details[open] > summary') ? null : control;
  }
  function hide() {
    clearTimeout(showTimer);
    clearTimeout(leaveTimer);
    if (anchor) {
      const ids = (anchor.getAttribute('aria-describedby') || '').split(/\s+/).filter(id => id && id !== bubble.id);
      if (ids.length) anchor.setAttribute('aria-describedby', ids.join(' '));
      else anchor.removeAttribute('aria-describedby');
    }
    anchor = null;
    bubble.hidden = true;
  }

  function show() {
    if (!target(anchor)?.getClientRects().length || document.querySelector('.workspace-activity[open]')) return hide();
    const text = anchor.dataset.tooltip;
    bubble.textContent = [text, anchor.disabled ? anchor.dataset.tooltipDetail : ''].filter(Boolean).join(' ');
    bubble.hidden = false;
    const rect = anchor.getBoundingClientRect();
    const {offsetWidth:width, offsetHeight:height} = bubble;
    const margin = 8;
    const nav = anchor.closest('.studio-steps');
    const rail = nav && nav.clientHeight > nav.clientWidth;
    const left = rail ? rect.right + margin : (rect.left + rect.right - width) / 2;
    const below = rect.bottom + margin;
    const top = rail ? (rect.top + rect.bottom - height) / 2 : below + height + margin <= innerHeight ? below : rect.top - height - margin;
    bubble.style.left = Math.max(margin, Math.min(left, innerWidth - width - margin)) + 'px';
    bubble.style.top = Math.max(margin, top) + 'px';
    anchor.setAttribute('aria-describedby', [anchor.getAttribute('aria-describedby'), bubble.id].filter(Boolean).join(' '));
  }

  function enter(next, delay) {
    clearTimeout(leaveTimer);
    if (anchor === next) return;
    hide();
    anchor = next;
    if (delay) showTimer = setTimeout(show, delay);
    else show();
  }

  document.addEventListener('pointerover', event => {
    if (event.pointerType === 'touch') return;
    if (bubble.contains(event.target)) clearTimeout(leaveTimer);
    else {
      const next = target(event.target);
      if (next) enter(next, 400);
    }
  }, options);
  document.addEventListener('pointerout', event => {
    if (!anchor || event.pointerType === 'touch') return;
    const comesFromTooltip = anchor.contains(event.target) || bubble.contains(event.target);
    const staysInTooltip = anchor.contains(event.relatedTarget) || bubble.contains(event.relatedTarget);
    if (comesFromTooltip && !staysInTooltip && !anchor.matches(':focus-visible')) {
      if (bubble.hidden) return hide();
      clearTimeout(leaveTimer);
      leaveTimer = setTimeout(hide, 140);
    }
  }, options);
  document.addEventListener('focusin', event => {
    const next = target(event.target);
    if (next?.matches(':focus-visible')) enter(next, 0);
  }, options);
  document.addEventListener('focusout', event => {
    if (anchor?.contains(event.target)) hide();
  }, options);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' || event.target.matches?.('select, input[type=color], summary')) hide();
  }, options);
  document.addEventListener('pointerdown', hide, {capture:true, ...options});
  document.addEventListener('scroll', hide, {capture:true, ...options});
  window.addEventListener('resize', hide, options);
  return () => { hide(); lifetime.abort(); };
}
