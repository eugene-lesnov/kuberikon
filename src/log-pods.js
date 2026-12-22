import { commandKey } from './controls.js';
import { t } from './i18n/index.js';
import { maxLogSources } from './log-streams.js';
import { showPreviousLogs } from './log-previous.js';
import { cell, oneLine, podAge } from './text.js';

function streamStatus(source) {
  if (!source) return '—';
  if (source.status === 'retrying') return t('logs.retryShort', { seconds: Math.max(0, Math.ceil((source.retryAt - Date.now()) / 1000)) });
  if (source.status === 'opening') return t('status.starting');
  if (source.status === 'error') return t('status.error');
  return t(source.status === 'ended' ? 'logs.endedShort' : 'logs.live');
}

function podName(name, width) {
  if (name.length <= width || width < 8) return cell(name, width);
  const suffix = Math.min(11, Math.floor(width / 2));
  return cell(name, width - suffix) + name.slice(-suffix);
}

export function showLogPods(app, { mode, pods = [], target = app.logs?.target, marked, onChoose }) {
  const logs = app.logs;
  const previousRun = mode === 'previous';
  if (previousRun && logs.sources.length === 1) return showPreviousLogs(app, logs.sources[0]);
  const manage = mode === 'manage';
  const add = mode === 'add';
  const multiple = manage || add || mode === 'open';
  const showStreams = manage || previousRun || mode === 'remove';
  let service = target?.kind === 'service' ? target : null;
  const namespace = target?.namespace ?? logs.sources[0].pod.namespace;
  const title = { open: 'logs.choosePod', manage: 'logs.sourcesTitle', previous: 'logs.previous', add: 'logs.addPod', remove: 'logs.removePod', replace: 'logs.replacePod' };
  const modal = app.showModal(t(title[mode]), { width: 112, height: 30 });
  modal.closeOnEscape = previousRun;
  let scope = previousRun ? 'active' : service ? 'service' : add ? 'namespace' : 'active';
  let request;
  let loadError = '';
  let sources = logs?.sources;
  let active = new Map(sources?.map(item => [item.pod.name, item]));
  const initial = manage ? sources.map(item => item.pod) : pods.filter(pod => marked?.has(pod.name));
  const marks = new Map(initial.map(pod => [pod.name, pod]));
  let edited = false;
  let matches = [];
  let warning = '';
  modal.onClose = () => request?.abort();

  const context = app.label(modal.dialog, '');
  const search = app.input({ placeholder: t(showStreams ? 'logs.searchSources' : 'logs.searchPods'), maxLength: 160 });
  modal.dialog.add(search);
  modal.search = search;
  const heading = app.label(modal.dialog, '');
  const select = app.select({ flexGrow: 1, minHeight: 2, options: [], showSelectionIndicator: false });
  modal.dialog.add(select);
  const empty = app.message(modal.dialog, '', { flexGrow: 1 });
  const detail = app.label(modal.dialog, '');
  const feedback = app.message(modal.dialog, '', { height: 2 });
  const current = () => select.getSelectedOption()?.value;
  const source = () => active.get(current()?.name);
  const limit = () => maxLogSources - (add ? active.size : 0);
  const allMarked = () => matches.length > 0 && matches.every(pod => marks.has(pod.name));
  const alreadyAdded = () => add && edited && marks.size === 0;
  const submit = (useMarks = edited || marks.size > 0) => {
    if (app.modal !== modal) return;
    if (sources !== logs?.sources) modal.refresh();
    if (alreadyAdded()) return app.closeModal();
    const selected = useMarks ? [...marks.values()] : current() ? [current()] : [];
    if (!selected.length || selected.length > limit()) return;
    if (previousRun) return showPreviousLogs(app, source());
    app.closeModal();
    return onChoose(selected, service);
  };
  const toggle = (items, clear) => {
    if (!clear && (items.length > limit() || marks.size + items.filter(pod => !marks.has(pod.name)).length > limit())) {
      warning = t('error.logSources');
      update();
      return;
    }
    for (const pod of items) {
      if (clear) marks.delete(pod.name);
      else marks.set(pod.name, pod);
    }
    edited = marks.size > 0;
    warning = '';
    render();
  };

  const actions = app.buttonRow(modal.dialog);
  const shortcuts = new Map();
  const action = (shortcut, label, run, enabled) => {
    const button = app.button(actions, t(label), run, { shortcut, showShortcut: true, enabled });
    shortcuts.set(shortcut, { button, run });
    return button;
  };
  const browse = (manage || add && service) && action('n', 'logs.namespacePods', () => {
    scope = scope === 'namespace' ? service ? 'service' : 'active' : 'namespace';
    return load();
  });
  const all = multiple && action('a', 'logs.selectAll', () => toggle(matches, allMarked()), () => !request && matches.length > 0);
  if (manage) {
    action('c', 'logs.container', () => app.chooseLogContainer(source()), () => Boolean(source()));
    action('h', 'logs.previous', () => showPreviousLogs(app, source()), () => Boolean(source()));
    action('r', 'logs.reconnect', async () => {
      const reconnect = app.logStreams.reconnectLogSource(logs, source());
      modal.refresh();
      await reconnect;
      if (app.modal === modal) modal.refresh();
    }, () => Boolean(source() && source().status !== 'opening'));
    action('d', 'group.remove', () => app.removeLogPod(source()), () => Boolean(source() && active.size > 1));
  }
  const replace = manage && action('b', 'logs.replace', () => app.chooseReplacementPod(source()), () => source()?.needsReplacement);
  const footer = app.buttonRow(modal.dialog, { footer: true });
  const cancel = app.button(footer, t('dialog.cancel'), () => app.cancelModal());
  const apply = app.button(footer, t('dialog.open'), submit, { primary: true, enabled: () => alreadyAdded() || marks.size > 0 || Boolean(current()) });

  function update() {
    const item = source();
    const pod = current();
    detail.content = pod ? oneLine(item ? `${pod.name} / ${item.container}` : pod.name) : '';
    const error = warning || item?.message || loadError;
    feedback.content = oneLine(error || (request ? t('resource.loadingPods') : multiple ? t('logs.checked', { count: marks.size, limit: limit() }) : ''));
    feedback.fg = error ? app.colors.error : app.colors.muted;
    if (replace) replace.visible = Boolean(item?.needsReplacement);
    app.refreshButtons();
  }

  function row(name, ready, status, restarts, age, state) {
    const width = Math.min(modal.width, app.renderer.width - 4) - 6;
    const nameWidth = width - 40 - (multiple ? 4 : 0) - (showStreams ? 11 : 0);
    return [podName(name, nameWidth), cell(ready, 5), cell(status, 16), cell(restarts, 8), cell(age, 7),
      ...(showStreams ? [cell(state, 10)] : [])].join(' ');
  }

  function label(pod) {
    const prefix = multiple ? marks.has(pod.name) ? '[x] ' : '[ ] ' : '';
    return prefix + row(pod.name, pod.ready, pod.status, pod.restarts, podAge(pod), streamStatus(active.get(pod.name)));
  }

  function render(preferredName) {
    const previous = preferredName ?? current()?.name ?? marks.keys().next().value ?? (previousRun ? app.logViewport.detailRecord?.source.pod.name : undefined);
    const terms = search.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const rows = showStreams ? [...active.values()].map(item => item.pod) : [];
    for (const pod of pods) if (mode === 'replace' || !active.has(pod.name)) rows.push(pod);
    modal.dialog.height = Math.min(30, Math.max(15, rows.length + (manage ? 13 : 12)));
    matches = terms.length ? rows.filter(pod => {
      const text = `${pod.name} ${pod.status} ${active.get(pod.name)?.container ?? ''}`.toLowerCase();
      return terms.every(term => text.includes(term));
    }) : rows;
    heading.content = ' ' + (multiple ? '    ' : '') + row(t('column.name'), t('column.ready'), t('column.status'), t('column.restarts'), t('column.age'), t('logs.stream'));
    select.options = matches.map(pod => ({ name: label(pod), description: '', value: pod }));
    select.setSelectedIndex(Math.max(0, matches.findIndex(pod => pod.name === previous)));
    if (!matches.length && select.focused) (alreadyAdded() ? apply : browse || search).focus();
    select.visible = Boolean(matches.length);
    empty.visible = !select.visible;
    empty.content = request ? t('resource.loadingPods') : t(terms.length ? 'logs.noPodMatches' : 'logs.noAvailable');
    const scopeLabel = scope === 'service' ? `service/${target.name}` : t(scope === 'namespace' ? 'logs.namespacePods' : 'logs.activePods');
    context.content = `${namespace} · ${scopeLabel}`;
    if (browse) app.setActionLabel(browse, t(scope !== 'namespace' ? 'logs.namespacePods' : service ? 'logs.servicePods' : 'logs.activePods'));
    if (all) app.setActionLabel(all, t(allMarked() ? 'logs.clearAll' : 'logs.selectAll'));
    app.setActionLabel(apply, t(alreadyAdded() ? 'dialog.close' : mode === 'remove' ? 'logs.removePod' : add ? 'logs.addSelected' :
      marks.size ? 'logs.openSelected' : 'dialog.open'));
    if (multiple) modal.navigationHint = t(edited ? 'logs.podKeys' : 'logs.openPodKeys');
    app.navigation.refresh();
    update();
  }

  async function load() {
    request?.abort();
    request = null;
    pods = [];
    loadError = warning = '';
    if (scope === 'active') { render(); return; }
    const controller = request = new AbortController();
    const backend = app.cluster.backend(logs.profile);
    render();
    try {
      let result;
      if (scope === 'service') {
        const resource = await backend.resource(logs.profile, target, controller.signal, { fresh: true });
        if (controller.signal.aborted || app.closing) return;
        service = resource;
        result = await backend.podsFor(logs.profile, resource, controller.signal);
      } else result = await backend.list(logs.profile, namespace, 'pod', controller.signal);
      if (controller.signal.aborted || app.closing) return;
      pods = result;
    } catch (error) {
      if (controller.signal.aborted || app.closing) return;
      loadError = error.message;
    }
    request = null;
    render();
    if (matches.length && (browse?.focused || search.focused && !search.value)) select.focus();
  }

  modal.refresh = () => {
    if (sources !== logs?.sources) {
      const focusedStream = source()?.streamId;
      if (manage || add) pods = pods.filter(pod => !active.has(pod.name));
      if (manage) {
        const unchecked = new Set();
        for (const item of sources) {
          if (!marks.delete(item.pod.name)) unchecked.add(item.streamId);
        }
        for (const item of logs.sources) {
          if (!unchecked.has(item.streamId)) marks.set(item.pod.name, item.pod);
        }
      }
      sources = logs.sources;
      active = new Map(sources.map(item => [item.pod.name, item]));
      if (add) for (const name of active.keys()) marks.delete(name);
      render(sources.find(item => item.streamId === focusedStream)?.pod.name);
      return;
    }
    if (!showStreams) return;
    let changed = false;
    for (const option of select.options) {
      const item = active.get(option.value.name);
      if (!item) break;
      option.value = item.pod;
      const name = label(item.pod);
      if (option.name !== name) { option.name = name; changed = true; }
    }
    if (changed) select.requestRender();
    update();
  };
  modal.focusables = [search, select, ...[...shortcuts.values()].map(item => item.button), cancel, apply];
  modal.handleKey = key => {
    if (key.ctrl || key.meta || key.option || search.focused) return false;
    if (select.focused && key.name === 'return') { void app.perform(() => submit(edited)); return true; }
    if (multiple && select.focused && key.name === 'space' && current()) { toggle([current()], marks.has(current().name)); return true; }
    const binding = shortcuts.get(commandKey(key));
    if (!binding?.button.visible || !binding.button.canActivate()) return false;
    void app.perform(binding.run);
    return true;
  };
  select.on('selectionChanged', update);
  select.on('itemSelected', () => multiple ? toggle([current()], marks.has(current().name)) : void app.perform(submit));
  modal.onResize = render;
  search.on('input', () => { warning = ''; render(); });
  app.navigationHint(modal);
  render();
  if (add || manage && service) void load();
  (matches.length ? select : browse || search).focus();
}
