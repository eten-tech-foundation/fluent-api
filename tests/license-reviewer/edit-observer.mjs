export async function observeEditor(page, selector) {
  const editor = await page.locator(selector).evaluateHandle((node) => {
    let blurs = 0;
    node.addEventListener('blur', () => blurs++);
    let disabled = node.disabled;
    const observeDisabled = (mutations) => {
      disabled ||= node.disabled || mutations.some(({ oldValue }) => oldValue !== null);
    };
    const observer = new MutationObserver(observeDisabled);
    observer.observe(node, {
      attributes: true,
      attributeFilter: ['disabled'],
      attributeOldValue: true,
    });
    return {
      node,
      blurCount: () => blurs,
      wasDisabled: () => {
        observeDisabled(observer.takeRecords());
        return disabled;
      },
    };
  });

  return () =>
    editor.evaluate(({ node, blurCount, wasDisabled }, selector) => {
      const field = document.querySelector(selector);
      const active = document.activeElement;
      return {
        sameNode: field === node,
        focus: active.matches('[data-row-id]') ? 'review row' : active.name || active.tagName,
        value: field?.value,
        selection: [field?.selectionStart, field?.selectionEnd, field?.selectionDirection],
        blurs: blurCount(),
        disabled: wasDisabled(),
        scrollY: window.scrollY,
      };
    }, selector);
}
