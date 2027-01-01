const reportRetry = 'Choose Download report to try again.';

function handoff(blob, filename) {
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
}

export function createDownloadAction(button, status, retry = reportRetry) {
  let active;

  function show(state, text) {
    status.dataset.state = state;
    status.textContent = text;
  }

  function clear() {
    active = undefined;
    button.removeAttribute('aria-disabled');
    show('', '');
  }

  async function run({ load, filename, current = () => true, onError }) {
    if (active || button.disabled || !current()) return;
    const attempt = {};
    active = attempt;
    const stillCurrent = () => active === attempt && current();
    // Native disabling blurs the activated button during preparation.
    button.setAttribute('aria-disabled', 'true');
    show('busy', 'Preparing download…');
    try {
      const blob = await load();
      if (!stillCurrent()) return;
      handoff(blob, filename);
      show('ready', 'Download sent to your browser.');
    } catch (error) {
      if (!stillCurrent()) return;
      show('error', `Download failed (${error.message}). ${retry}`);
      onError?.(error);
    } finally {
      if (active === attempt) {
        if (current()) {
          active = undefined;
          button.removeAttribute('aria-disabled');
        } else clear();
      }
    }
  }

  return { clear, run };
}
