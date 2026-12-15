export async function observeEditor(page, selector) {
  const editor = await page.locator(selector).evaluateHandle((node) => {
    let blurs = 0;
    node.addEventListener('blur', () => blurs++);
    return { node, blurCount: () => blurs };
  });

  return () =>
    editor.evaluate(({ node, blurCount }, selector) => {
      const field = document.querySelector(selector);
      const active = document.activeElement;
      return {
        sameNode: field === node,
        focus: active.matches('[data-row-id]') ? 'review row' : active.name || active.tagName,
        value: field?.value,
        selection: [field?.selectionStart, field?.selectionEnd, field?.selectionDirection],
        blurs: blurCount(),
        scrollY: window.scrollY,
      };
    }, selector);
}
