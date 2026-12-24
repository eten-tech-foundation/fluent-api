export function createInteractionIntent(document) {
  let version = 0;
  let restoring = false;
  function invalidate() {
    version++;
  }

  document.addEventListener(
    'focusin',
    () => {
      if (!restoring) invalidate();
    },
    true
  );
  for (const event of [
    'input',
    'compositionstart',
    'compositionupdate',
    'compositionend',
    'pointerdown',
    'keydown',
    'wheel',
    'touchstart',
    'touchmove',
  ])
    document.addEventListener(event, invalidate, { capture: true, passive: true });

  function capture() {
    const started = version;
    return {
      current: () => started === version,
      restore(target, run = () => target.focus()) {
        if (started !== version || !target?.getClientRects().length) return false;
        const previous = restoring;
        restoring = true;
        try {
          run();
        } finally {
          restoring = previous;
        }
        return true;
      },
    };
  }
  return {
    capture,
    start() {
      invalidate();
      return capture();
    },
  };
}

let interaction;
function tracker() {
  return (interaction ??= createInteractionIntent(document));
}
export const captureInteraction = () => tracker().capture();
export const startNavigation = () => tracker().start();
