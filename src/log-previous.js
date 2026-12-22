import { commandKey } from './controls.js';
import { t } from './i18n/index.js';
import { LogViewport } from './log-viewport.js';
import { initialLogLines, LogBuffer } from './logs.js';
import { oneLine } from './text.js';

export function showPreviousLogs(app, source) {
  const logs = app.logs;
  if (!logs?.sources.includes(source)) return;
  const previous = { pod: source.pod, container: source.container, label: source.label, previous: true };
  const modal = app.showModal(t('logs.previous'), { width: 112, height: 32 });
  const controller = app.logStreams.beginLogAction(logs);
  modal.onClose = () => controller.abort();
  modal.closeOnEscape = true;
  app.label(modal.dialog, previous.label);
  const search = app.input({ placeholder: t('logs.filter'), maxLength: 160 });
  modal.dialog.add(search);
  modal.search = search;
  const meta = app.label(modal.dialog, '');
  const update = () => {
    const parts = [t('logs.buffered', { count: viewport.records.length })];
    if (viewport.query) parts.push(t('logs.matches', { current: viewport.matchIndex, count: viewport.matchCount }));
    meta.content = parts.join(' · ');
  };
  const viewport = new LogViewport(app.renderer, { colors: app.colors, onChange: update });
  viewport.wrap = app.logViewport.wrap;
  viewport.separators = app.logViewport.separators;
  modal.dialog.add(viewport);
  modal.contentControl = modal.logViewport = viewport;
  search.on('input', () => viewport.setQuery(search.value));

  const feedback = app.message(modal.dialog, '', { height: 2 });
  const buttons = app.buttonRow(modal.dialog, { footer: true });
  const shortcuts = new Map();
  const action = (shortcut, label, run, options) => {
    shortcuts.set(shortcut, run);
    return app.button(buttons, label, run, { shortcut, showShortcut: true, ...options });
  };
  const wrap = action('v', '', () => {
    app.toggleWrap();
    viewport.setWrap(app.logViewport.wrap);
    updateButtons();
  });
  const separators = action('s', '', () => {
    app.logViewport.toggleSeparators();
    viewport.toggleSeparators();
    updateButtons();
  });
  const updateButtons = () => {
    app.setActionLabel(wrap, t(viewport.wrap ? 'action.wrapOn' : 'action.wrapOff'));
    app.setActionLabel(separators, t(viewport.separators ? 'action.separatorsOn' : 'action.separatorsOff'));
  };
  let depth = initialLogLines;
  let more = false;
  let loading = false;
  const load = async () => {
    if (loading || controller.signal.aborted) return;
    loading = true;
    feedback.fg = app.colors.muted;
    feedback.content = t('logs.previousLoading');
    app.refreshButtons();
    const history = new LogBuffer();
    const tail = more ? Math.min(Number.MAX_SAFE_INTEGER, depth * 2) : depth;
    const request = app.logStreams.readLogHistory(logs, previous, controller.signal, history, tail);
    app.logStreams.logClosures.add(request);
    try {
      const { count } = await request;
      if (controller.signal.aborted || app.closing) return;
      const records = history.matching();
      const offset = records.length - viewport.records.length;
      if (viewport.records.every((record, index) => records[index + offset]?.text === record.text)) {
        viewport.records.forEach((record, index) => { records[index + offset] = record; });
      } else if (more) {
        more = false;
        app.setActionLabel(reload, t('action.refresh'));
        feedback.fg = app.colors.warn;
        feedback.content = t('logs.previousChanged');
        return;
      }
      viewport.emptyMessage = t('logs.previousEmpty');
      viewport.setRecords(records);
      if (viewport.query && !viewport.currentMatch) viewport.findMatch(1, true);
      more = count === tail;
      depth = tail;
      app.setActionLabel(reload, t(more ? 'logs.older' : 'action.refresh'));
      feedback.content = '';
      update();
    } catch (error) {
      if (controller.signal.aborted || app.closing) return;
      feedback.fg = app.colors.error;
      feedback.content = t('logs.previousUnavailable', { reason: oneLine(error.message) });
      app.setActionLabel(reload, t('action.retry'));
    } finally {
      app.logStreams.logClosures.delete(request);
      loading = false;
      if (!controller.signal.aborted && !app.closing) app.refreshButtons();
    }
  };
  const reload = action('r', t('action.refresh'), load, { enabled: () => !loading });
  const current = action('h', t('logs.current'), () => app.closeModal(), { primary: true });
  shortcuts.set('q', () => app.closeModal());
  shortcuts.set('y', () => app.copySelection());
  modal.focusables = [search, viewport, wrap, separators, reload, current];
  modal.handleKey = key => {
    if (key.ctrl || key.meta || key.option || search.focused) return false;
    const run = shortcuts.get(commandKey(key));
    if (!run) return false;
    void app.perform(run);
    return true;
  };
  app.navigationHint(modal);
  updateButtons();
  update();
  viewport.emptyMessage = '';
  viewport.focus();
  void load();
}
