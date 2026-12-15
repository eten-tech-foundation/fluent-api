import { afterEach, expect, it, vi } from 'vitest';

async function reportControls() {
  const controls = new Map();
  const element = (id) => {
    if (!controls.has(id)) {
      controls.set(
        id,
        Object.assign(new EventTarget(), {
          value: '',
          querySelector: () => element(`${id}-summary`),
        })
      );
    }
    return controls.get(id);
  };
  vi.stubGlobal('document', { getElementById: element });
  const { initReportControls, renderReportControls } = await import('./assets/report-controls.js');
  const setup = {
    state: 'previewed',
    preview: { token: 'preview' },
    reportDir: '/reports',
  };
  const path = element('report-path');
  const format = element('report-format');
  const button = element('report-write');
  format.value = 'html';
  initReportControls(vi.fn(), () => setup);
  renderReportControls(setup, false);
  return {
    path,
    format,
    button,
    changeDirectory() {
      setup.reportDir = '/new-reports';
      renderReportControls(setup, false);
    },
    leavePath(target = format) {
      document.activeElement = target;
      path.dispatchEvent(Object.assign(new Event('blur'), { relatedTarget: target }));
    },
  };
}

afterEach(() => {
  vi.resetModules();
  vi.unstubAllGlobals();
});

it('updates the untouched suggested path on departure using the current report directory and format', async () => {
  const { path, format, changeDirectory, leavePath } = await reportControls();
  document.activeElement = path;
  changeDirectory();
  expect(path.value).toBe('/reports/license-impact.html');
  leavePath();
  expect(path.value).toBe('/new-reports/license-impact.html');
  format.value = 'markdown';
  format.dispatchEvent(new Event('change'));
  expect(path.value).toBe('/new-reports/license-impact.md');
});

it('keeps the cleared path and disabled Export through directory and format changes', async () => {
  const { path, format, button, changeDirectory, leavePath } = await reportControls();
  document.activeElement = path;
  path.value = '';
  path.dispatchEvent(new Event('input'));
  changeDirectory();
  expect(path.value).toBe('');
  expect(button.disabled).toBe(true);
  leavePath();
  format.value = 'markdown';
  format.dispatchEvent(new Event('change'));
  expect(path.value).toBe('');
  expect(button.disabled).toBe(true);
});

it('keeps the displayed suggestion while moving to Export and refreshes it on departure', async () => {
  const { path, format, button, changeDirectory, leavePath } = await reportControls();
  document.activeElement = path;
  changeDirectory();
  leavePath(button);
  changeDirectory();
  expect(path.value).toBe('/reports/license-impact.html');
  document.activeElement = format;
  button.dispatchEvent(Object.assign(new Event('blur'), { relatedTarget: format }));
  expect(path.value).toBe('/new-reports/license-impact.html');
});
