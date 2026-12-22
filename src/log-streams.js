import { limitRecord } from './text.js';
import { LogBuffer, initialLogLines } from './logs.js';
import { t } from './i18n/index.js';

const permanentLogError = /forbidden|unauthorized|permission denied|\b(?:ENOENT|ENOTDIR|EISDIR|EACCES)\b|unknown flag|unknown command|invalid configuration|error loading config|kubeconfig|\.kuber|current-context|selected context|static credentials|not found in PATH|no context exists|context .*does not exist|certificate (?:has expired|signed by unknown|is not)|x509:|container .* (?:not found|not valid)|container .* is not valid/i;
const missingPod = /\bNotFound\b|\bpods?\b[^\n]*\bnot found\b/i;
export const maxLogSources = 16;

export class LogStreams {
  constructor(app) {
    this.app = app;
    this.logClosures = new Set();
  }

  async changeLogSources(candidates, { automatic = false } = {}) {
    const app = this.app;
    const logs = app.logs;
    if (!logs || app.closing || !candidates.length || candidates.length > maxLogSources) return;
    if (!automatic) this.beginLogAction(logs);
    this.cancelLogHistory(logs);
    logs.historyError = null;
    const revision = logs.sourceRevision = (logs.sourceRevision ?? 0) + 1;
    const previous = logs.sources;
    const sources = candidates.map(candidate => previous.find(source => this.logSourceKey(source) === this.logSourceKey(candidate)) ?? {
      streamId: candidate.streamId ?? Symbol(), pod: candidate.pod, container: candidate.container, serviceTarget: candidate.serviceTarget,
      label: `${candidate.pod.namespace}/${candidate.pod.name}/${candidate.container}`, status: 'opening',
    });
    logs.sources = sources;
    const history = new Set(sources);
    const stopped = previous.filter(source => !history.has(source));
    const replaceAll = !automatic && previous.length > 0 && stopped.length === previous.length;
    if (replaceAll) logs.buffer.clear();
    else if (!automatic && stopped.length) {
      const removed = new Set(stopped.map(source => source.streamId));
      logs.buffer.records = logs.buffer.records.filter(record => !removed.has(record.source.streamId));
    }
    for (const record of logs.buffer.records) history.add(record.source);
    const combined = new Set([...history].map(source => this.logSourceKey(source))).size > 1;
    for (const source of history) {
      source.caption = combined ? `${source.pod.name}/${source.container}` : '';
    }
    logs.buffer.displayed = 0;
    const closing = Promise.allSettled(stopped.map(source => this.stopLogSource(source)));
    this.logClosures.add(closing);
    await closing;
    this.logClosures.delete(closing);
    if (app.logs !== logs || app.closing) return;
    if (replaceAll && logs.sourceRevision === revision) app.resetLogHistory();
    for (const source of sources) {
      if (logs.sources.includes(source) && !previous.includes(source) && !source.handle) this.openLogStream(logs, source);
    }
    if (logs.sourceRevision !== revision) { app.updateLogMeta(); return; }
    logs.dirty = true;
    const failure = sources.find(source => source.status === 'error')?.message;
    this.logMessage(logs, failure || t('logs.open'), Boolean(failure));
    app.updateHeader();
    app.flushLogs(true);
    this.scheduleLogHistory();
  }

  cancelLogHistory(logs) {
    clearTimeout(logs.historyTimer);
    logs.historyTimer = null;
    logs.historyController?.abort();
  }

  hasOlderLogs(logs = this.app.logs) {
    return Boolean(logs?.sources.some(source => !source.historyComplete));
  }

  scheduleLogHistory() {
    const app = this.app;
    const logs = app.logs;
    if (!logs || app.closing) return;
    const query = app.logViewport.query;
    if (logs.historyQuery !== query) {
      logs.historyQuery = query;
      logs.historyError = null;
      clearTimeout(logs.historyTimer);
      logs.historyTimer = null;
    }
    const wanted = query || !app.logViewport.following && app.logViewport.scrollTop < Math.max(1, app.logViewport.contentHeight);
    if (!wanted) { clearTimeout(logs.historyTimer); logs.historyTimer = null; return; }
    if (logs.historyRequest || logs.historyTimer || logs.historyError || !this.hasOlderLogs(logs)) return;
    logs.historyTimer = setTimeout(() => {
      logs.historyTimer = null;
      void this.loadLogHistory();
    }, query ? 300 : 100);
    app.updateLogMeta();
  }

  reloadLogs() {
    return this.loadLogHistory({ reload: true });
  }

  loadLogHistory({ reload = false } = {}) {
    const app = this.app;
    const logs = app.logs;
    if (!logs || app.closing) return Promise.resolve();
    if (logs.historyRequest) return logs.historyRequest;
    if (!reload && !this.hasOlderLogs(logs)) return Promise.resolve();
    clearTimeout(logs.historyTimer);
    logs.historyTimer = null;
    logs.historyError = null;
    logs.historyQuery ??= app.logViewport.query;
    const revision = logs.sourceRevision;
    const controller = reload ? this.beginLogAction(logs) : new AbortController();
    logs.historyController = controller;
    if (reload) this.logMessage(logs, t('logs.reloadingHistory'));
    const work = this.readMoreLogHistory(logs, controller, reload).catch(error => {
      if (app.logs !== logs || app.closing || controller.signal.aborted) return;
      logs.historyError = error.message;
      this.logMessage(logs, t('logs.historyReloadFailed', { reason: error.message }), true);
    }).finally(() => {
      this.logClosures.delete(work);
      if (logs.historyRequest !== work) return;
      logs.historyRequest = null;
      logs.historyController = null;
      if (app.logs !== logs || app.closing) return;
      if (!controller.signal.aborted || logs.sourceRevision !== revision) this.scheduleLogHistory();
      else if (reload) this.logMessage(logs, t('logs.historyReloadCancelled'));
      app.updateLogMeta();
      app.flushLogs(true);
    });
    logs.historyRequest = work;
    this.logClosures.add(work);
    app.updateLogMeta();
    return work;
  }

  async readMoreLogHistory(logs, controller, reload) {
    const app = this.app;
    const sources = logs.sources.filter(source => reload || !source.historyComplete);
    const revision = logs.sourceRevision;
    const history = new LogBuffer();
    const counts = new Map(sources.map(source => [source, 0]));
    for (const record of logs.buffer.records) {
      if (!record.error && counts.has(record.source)) counts.set(record.source, counts.get(record.source) + 1);
    }
    const results = await Promise.allSettled(sources.map(source => {
      const depth = Math.max(initialLogLines, source.historyTail ?? 0, counts.get(source));
      const tail = reload ? depth : Math.min(Number.MAX_SAFE_INTEGER, depth * 2);
      return this.readLogHistory(logs, source, controller.signal, history, tail);
    }));
    if (app.logs !== logs || app.closing || logs.sourceRevision !== revision || controller.signal.aborted) return;
    const failure = results.find(result => result.status === 'rejected');
    if (failure) throw failure.reason;
    for (const record of logs.buffer.merge(history)) {
      if (!record.source.handle || record.source.lastTimestamp && record.time < Date.parse(record.source.lastTimestamp)) continue;
      const pending = record.source.historyReplay ??= new Map();
      pending.set(record.text, (pending.get(record.text) ?? 0) + 1);
    }
    for (const { value: { source, pod, lastTimestamp, count, tail } } of results) {
      source.historyTail = tail;
      source.historyComplete = count < tail;
      if (!reload || source.handle || source.recoveryController || source.stopping) continue;
      clearTimeout(source.retryTimer);
      source.retryTimer = null;
      source.retryAt = null;
      source.retries = 0; source.connectedAt = null;
      source.pod = pod;
      source.lastTimestamp = lastTimestamp ?? source.lastTimestamp;
      if (pod.terminalContainers?.includes(source.container) || ['Completed', 'Failed'].includes(pod.status)) source.status = 'ended';
      else this.openLogStream(logs, source);
    }
    logs.dirty = true;
    app.flushLogs(true);
    if (app.logViewport.query && !app.logViewport.currentMatch && !app.logViewport.following) app.logViewport.findMatch(1, true);
    if (reload) this.logMessage(logs, t('logs.historyReloaded', { count: logs.buffer.records.length }));
    else if (app.logViewport.query && !this.hasOlderLogs(logs)) {
      this.logMessage(logs, t(app.logViewport.matchCount ? 'logs.historySearched' : 'logs.noMatches', { count: app.logViewport.matchCount }));
    }
  }

  async readLogHistory(logs, source, signal, history, tail = initialLogLines) {
    const backend = this.app.cluster.backend(logs.profile);
    const pod = await backend.resource(logs.profile, source.pod, signal, { fresh: true });
    if (signal.aborted) throw new DOMException(t('error.requestCancelled'), 'AbortError');
    if (pod.uid !== source.pod.uid) throw new Error(t('logs.podGone', { name: source.pod.name }));
    if (!pod.containers.includes(source.container)) throw new Error(t('logs.containerMissing', { name: source.container }));
    let diagnostic = '';
    let lastTimestamp;
    let count = 0;
    const handle = backend.logs(logs.profile, pod, source.container, {
      onLine: (text, error) => {
        if (error) diagnostic = (diagnostic + '\n' + text).slice(-8192);
        else {
          count++;
          history.add(text, false, source);
          const timestamp = /^(\d{4}-\d{2}-\d{2}T\S+)\s/.exec(text)?.[1];
          if (timestamp && Number.isFinite(Date.parse(timestamp))) lastTimestamp = timestamp;
        }
      },
    }, { follow: false, tail, previous: source.previous });
    let failure;
    const abort = () => { failure = new DOMException(t('error.requestCancelled'), 'AbortError'); void handle.stop(); };
    signal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => {
      failure ??= new Error(t('error.requestTimeout', { seconds: 25 }));
      void handle.stop();
    }, 25000);
    try {
      if (signal.aborted) abort();
      const result = await handle.done;
      if (failure) throw failure;
      if (result.error || result.code !== 0) throw new Error(result.error?.message || diagnostic.trim() || t('error.kubectlExit', { code: result.code }));
      return { source, pod, lastTimestamp, count, tail };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      await handle.stop();
    }
  }

  beginLogAction(logs) {
    const app = this.app;
    const controller = app.beginAction();
    logs.actionRequest = controller;
    return controller;
  }

  logMessage(logs, message, error = false) {
    const app = this.app;
    if (app.logs === logs) app.setStatus(message, error);
  }

  logSourceKey(source) {
    return `${source.pod.namespace}/${source.pod.uid ?? source.pod.name}/${source.container}`;
  }

  openLogStream(logs, source) {
    const app = this.app;
    source.status = 'opening';
    source.message = '';
    source.needsReplacement = false;
    source.retryAt = null;
    let diagnostic = '';
    let permanent = false;
    const replay = new Map();
    if (source.lastTimestamp) {
      const since = Date.parse(source.lastTimestamp);
      for (const record of logs.buffer.records) {
        if (!record.error && record.time >= since && this.logSourceKey(record.source) === this.logSourceKey(source)) {
          replay.set(record.text, (replay.get(record.text) ?? 0) + 1);
        }
      }
    }
    source.historyReplay = null;
    let handle;
    const active = () => app.logs === logs && !app.closing && logs.sources.includes(source) && source.handle === handle;
    try {
      handle = app.cluster.backend(logs.profile).logs(logs.profile, source.pod, source.container, {
        onLine: (text, error) => {
          if (!active()) return;
          if (error) {
            diagnostic = (diagnostic + '\n' + text).slice(-8192);
            if (permanentLogError.test(text)) permanent = true;
          }
          if (!error) {
            const timestamp = /^(\d{4}-\d{2}-\d{2}T\S+)\s/.exec(text)?.[1];
            if (timestamp && Number.isFinite(Date.parse(timestamp))) {
              source.lastTimestamp = timestamp;
              if (replay.size || source.historyReplay?.size) {
                const value = limitRecord(text);
                const counts = replay.has(value) ? replay : source.historyReplay;
                const remaining = counts?.get(value) ?? 0;
                if (remaining) {
                  if (remaining === 1) counts.delete(value);
                  else counts.set(value, remaining - 1);
                  return;
                }
              }
            }
          }
          logs.buffer.add(text, error, source);
          source.status = 'live';
          logs.dirty = true;
        },
        onClose: result => {
          if (!active()) return;
          source.handle = null;
          source.status = result.error || result.code ? 'error' : 'ended';
          source.message = result.error ? result.error.code === 'ENOENT' ? t('error.kubectlMissing') : result.error.message :
            result.code ? diagnostic.trim() || t('error.kubectlExit', { code: result.code }) : '';
          if (!result.error && !permanent && !source.pod.terminalContainers?.includes(source.container)) this.scheduleLogRetry(logs, source);
          logs.dirty = true;
          if (source.status === 'error' && source.message) this.logMessage(logs, source.message, true);
          app.updateHeader();
        },
      }, source.lastTimestamp ? { sinceTime: source.lastTimestamp, tail: -1 } : { tail: initialLogLines });
      source.handle = handle;
      source.status = 'live';
      source.connectedAt = Date.now();
    } catch (error) {
      source.status = 'error';
      source.message = error.message;
      this.logMessage(logs, error.message, true);
    }
  }

  stopLogSource(source) {
    source.historyReplay = null;
    clearTimeout(source.retryTimer);
    source.retryTimer = null;
    source.retryAt = null;
    source.recoveryController?.abort();
    source.recoveryController = null;
    if (source.stopping) return source.stopping;
    const handle = source.handle;
    source.handle = null;
    const stopping = Promise.resolve(handle?.stop()).finally(() => { if (source.stopping === stopping) source.stopping = null; });
    source.stopping = stopping;
    return stopping;
  }

  async reconnectLogSource(logs, source) {
    if (this.app.logs !== logs || this.app.closing || !logs.sources.includes(source) || source.status === 'opening') return;
    source.status = 'opening';
    source.message = '';
    source.retries = 0;
    this.app.updateHeader();
    await this.stopLogSource(source);
    if (this.app.logs !== logs || this.app.closing || !logs.sources.includes(source) || source.handle) return;
    await this.runLogRecovery(logs, source, { readHistory: true });
    if (this.app.logs === logs && logs.sources.includes(source) && source.status === 'live') {
      this.logMessage(logs, t('logs.reconnected', { name: source.pod.name }));
    }
  }

  scheduleLogRetry(logs, source) {
    const app = this.app;
    if (app.logs !== logs || app.closing || !logs.sources.includes(source) || source.retryTimer) return;
    if (source.connectedAt && Date.now() - source.connectedAt >= 30000) source.retries = 0;
    source.connectedAt = null;
    source.retries = (source.retries ?? 0) + 1;
    const delay = Math.min(3000 * source.retries, 15000);
    source.status = 'retrying';
    source.retryAt = Date.now() + delay;
    source.retryTimer = setTimeout(() => {
      source.retryTimer = null;
      void this.runLogRecovery(logs, source);
    }, delay);
    app.updateHeader();
  }

  runLogRecovery(logs, source, options) {
    const app = this.app;
    const work = this.recoverLogSource(logs, source, options).catch(error => {
      if (app.logs !== logs || app.closing || !logs.sources.includes(source)) return;
      source.status = 'error'; source.message = error.message;
      this.logMessage(logs, source.message, true);
    }).finally(() => this.logClosures.delete(work));
    this.logClosures.add(work);
    return work;
  }

  async replacementPods(logs, source, signal) {
    const app = this.app;
    const backend = app.cluster.backend(logs.profile);
    const service = await backend.resource(logs.profile, source.serviceTarget, signal, { fresh: true });
    const pods = await backend.podsFor(logs.profile, service, signal);
    return pods.filter(pod => !['Completed', 'Succeeded', 'Failed', 'Terminating'].includes(pod.status) &&
      !logs.sources.some(other => other !== source && other.pod.namespace === pod.namespace && other.pod.name === pod.name));
  }

  async replaceLogPod(logs, source, pod, signal) {
    const app = this.app;
    if (pod.compact) pod = await app.cluster.backend(logs.profile).resource(logs.profile, pod, signal, { fresh: true });
    if (signal.aborted || app.closing || app.logs !== logs || !logs.sources.includes(source)) return;
    if (!pod.containers.includes(source.container)) throw new Error(t('logs.containerMissing', { name: source.container }));
    if (logs.sources.some(other => other !== source && this.logSourceKey(other) === this.logSourceKey({ pod, container: source.container }))) {
      source.needsReplacement = Boolean(source.serviceTarget);
      source.status = 'error'; source.message = t('logs.replacementUsed');
      this.logMessage(logs, source.message, true);
      return;
    }
    const replacement = { streamId: source.streamId, pod, container: source.container, serviceTarget: source.serviceTarget };
    return this.changeLogSources(logs.sources.map(other => other === source ? replacement : other), { automatic: true });
  }

  async recoverLogSource(logs, source, { readHistory = false } = {}) {
    const app = this.app;
    if (app.logs !== logs || app.closing || !logs.sources.includes(source)) return;
    const controller = new AbortController();
    source.recoveryController = controller;
    source.status = 'opening';
    source.retryAt = null;
    app.updateHeader();
    const active = () => !controller.signal.aborted && app.logs === logs && !app.closing && logs.sources.includes(source);
    try {
      let pod;
      try { pod = await app.cluster.backend(logs.profile).resource(logs.profile, source.pod, controller.signal, { fresh: true }); }
      catch (error) {
        if (!missingPod.test(error.message) || !active()) throw error;
        if (!source.serviceTarget) {
          source.status = 'error'; source.message = t('logs.podGone', { name: source.pod.name });
          this.logMessage(logs, source.message, true);
          return;
        }
        const pods = await this.replacementPods(logs, source, controller.signal);
        if (!active()) return;
        if (pods.length === 1) { await this.replaceLogPod(logs, source, pods[0], controller.signal); return; }
        source.needsReplacement = true;
        if (pods.length > 1) {
          source.status = 'error'; source.message = t('logs.replacementChoice');
          this.logMessage(logs, source.message, true);
        } else this.scheduleLogRetry(logs, source);
        return;
      }
      if (!active()) return;
      if (pod.uid !== source.pod.uid) { await this.replaceLogPod(logs, source, pod, controller.signal); return; }
      source.pod = pod;
      if (!pod.containers.includes(source.container)) {
        source.status = 'error'; source.message = t('logs.containerMissing', { name: source.container });
        this.logMessage(logs, source.message, true);
      } else if (!readHistory && (pod.terminalContainers.includes(source.container) || ['Completed', 'Failed'].includes(pod.status))) source.status = 'ended';
      else if (!source.handle) this.openLogStream(logs, source);
    } catch (error) {
      if (!active() || error.name === 'AbortError') return;
      source.message = error.message;
      if (permanentLogError.test(error.message) || error.message === t('logs.containerMissing', { name: source.container })) {
        source.status = 'error'; this.logMessage(logs, source.message, true);
      } else this.scheduleLogRetry(logs, source);
    } finally {
      if (source.recoveryController === controller) source.recoveryController = null;
      if (app.logs === logs && !app.closing) { logs.dirty = true; app.updateHeader(); }
    }
  }
}
