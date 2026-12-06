'use strict';

// O download e a determinação final do nome são controlados no service worker.
// Somente downloads iniciados na própria interface podem ser redirecionados.
const SESSION_KEY = 'umd_pending_jobs_v1';
const JOB_TTL_MS = 24 * 60 * 60 * 1000;
const WIN_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;

const pendingByUrl = new Map();
const pendingById = new Map();
let hydrated = false;
let hydrationPromise = null;

function sanitizeSegment(segment) {
  let clean = String(segment || '')
    .replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  if (!clean || clean === '.' || clean === '..') return '';
  if (WIN_RESERVED_RE.test(clean)) clean = `_${clean}`;
  return clean;
}

function sanitizeRelativeFilename(raw) {
  if (typeof raw !== 'string' || !raw || raw.startsWith('/') || raw.includes('\\')) return null;
  const parts = raw.split('/');
  if (parts.some(s => !s || s === '.' || s === '..')) return null;
  const sanitized = [];
  for (const part of parts) {
    const clean = sanitizeSegment(part);
    if (!clean) return null;
    sanitized.push(clean);
  }
  return sanitized.join('/');
}

function indexJob(job) {
  const items = pendingByUrl.get(job.url) || [];
  if (!items.includes(job)) {
    items.push(job);
    pendingByUrl.set(job.url, items);
  }
  if (job.id != null) pendingById.set(job.id, job);
}

function removeJobFromMaps(job) {
  if (!job) return;
  if (job.id != null) pendingById.delete(job.id);
  const items = pendingByUrl.get(job.url);
  if (items) {
    const rest = items.filter(item => item !== job);
    if (rest.length) pendingByUrl.set(job.url, rest);
    else pendingByUrl.delete(job.url);
  }
}

function persistJobs() {
  if (!chrome.storage?.session) return;
  const cutoff = Date.now() - JOB_TTL_MS;
  const seen = new Set();
  const list = [];
  for (const items of pendingByUrl.values()) {
    for (const job of items) {
      if (seen.has(job)) continue;
      seen.add(job);
      if (job.createdAt && job.createdAt < cutoff) continue;
      list.push({
        url: job.url,
        filename: job.filename,
        id: job.id,
        createdAt: job.createdAt || Date.now()
      });
    }
  }
  chrome.storage.session.set({ [SESSION_KEY]: list }).catch(err => {
    console.warn('Falha ao persistir fila de downloads na sessão:', err);
  });
}

function ensureHydrated() {
  if (hydrated) return Promise.resolve();
  if (hydrationPromise) return hydrationPromise;
  if (!chrome.storage?.session) {
    hydrated = true;
    return Promise.resolve();
  }
  hydrationPromise = chrome.storage.session
    .get(SESSION_KEY)
    .then(data => {
      const stored = Array.isArray(data?.[SESSION_KEY]) ? data[SESSION_KEY] : [];
      const cutoff = Date.now() - JOB_TTL_MS;
      for (const entry of stored) {
        if (!entry || typeof entry.url !== 'string' || typeof entry.filename !== 'string') continue;
        if (entry.createdAt && entry.createdAt < cutoff) continue;
        if (entry.id != null && pendingById.has(entry.id)) continue;
        const existingForUrl = pendingByUrl.get(entry.url) || [];
        const duplicate = existingForUrl.some(
          item => item.id === entry.id && item.filename === entry.filename
        );
        if (duplicate) continue;
        indexJob({
          url: entry.url,
          filename: entry.filename,
          id: Number.isInteger(entry.id) ? entry.id : null,
          createdAt: entry.createdAt || Date.now()
        });
      }
      hydrated = true;
    })
    .catch(err => {
      console.warn('Falha ao restaurar fila de downloads da sessão:', err);
      hydrated = true;
    });
  return hydrationPromise;
}

function addJob(job) {
  indexJob(job);
  persistJobs();
}

function forgetJob(job) {
  if (!job) return;
  removeJobFromMaps(job);
  persistJobs();
}

function resolveJobForDownloadItem(item) {
  let job = pendingById.get(item.id);
  if (!job) {
    job = (pendingByUrl.get(item.url) || []).find(x => x.id == null || x.id === item.id);
  }
  if (!job && item.finalUrl) {
    job = (pendingByUrl.get(item.finalUrl) || []).find(x => x.id == null || x.id === item.id);
  }
  return job || null;
}

ensureHydrated();

chrome.action.onClicked.addListener(async tab => {
  const params = new URLSearchParams();
  if (typeof tab?.id === 'number') params.set('tab', String(tab.id));
  if (/^https?:\/\//i.test(tab?.url || '')) params.set('page', tab.url);
  const suffix = params.size ? `?${params}` : '';
  try { await chrome.tabs.create({ url: chrome.runtime.getURL(`index.html${suffix}`) }); }
  catch (err) { console.error('Não foi possível abrir a extensão:', err); }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== 'UMD_DOWNLOAD') return false;
  // Mensagens enviadas por content scripts em páginas externas são ignoradas.
  const ownUrl = chrome.runtime.getURL('');
  if (!sender.url?.startsWith(ownUrl)) {
    sendResponse({ error: 'Solicitação de origem não autorizada.' });
    return false;
  }
  const { url, filename: rawFilename } = message;
  const filename = sanitizeRelativeFilename(rawFilename);
  if (typeof url !== 'string' || !/^(?:https?:|blob:|data:)/i.test(url) || !filename) {
    sendResponse({ error: 'Endereço ou nome de arquivo inválido.' });
    return false;
  }

  ensureHydrated()
    .then(() => {
      const job = { url, filename, id: null, createdAt: Date.now() };
      addJob(job);
      return chrome.downloads
        .download({ url, filename, saveAs: false, conflictAction: 'uniquify' })
        .then(id => {
          if (!Number.isInteger(id)) throw new Error('O Chrome não iniciou o download.');
          job.id = id;
          pendingById.set(id, job);
          persistJobs();
          sendResponse({ id });
        })
        .catch(err => {
          forgetJob(job);
          sendResponse({ error: err.message || 'Erro ao iniciar o download.' });
        });
    })
    .catch(err => {
      sendResponse({ error: err.message || 'Erro ao iniciar o download.' });
    });

  return true;
});

// Segunda oportunidade de impor o caminho. Outros gerenciadores/extensões
// ainda podem ter prioridade, razão pela qual a interface verifica o destino real.
chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  const applySuggestion = () => {
    const job = resolveJobForDownloadItem(item);
    if (job) {
      job.id = item.id;
      pendingById.set(item.id, job);
      persistJobs();
      suggest({ filename: job.filename, conflictAction: 'uniquify' });
    } else {
      suggest();
    }
  };

  if (hydrated) {
    applySuggestion();
    return false;
  }

  ensureHydrated()
    .then(applySuggestion)
    .catch(() => suggest());
  return true;
});

chrome.downloads.onChanged.addListener(delta => {
  if (delta.state?.current === 'complete' || delta.state?.current === 'interrupted') {
    ensureHydrated().then(() => {
      forgetJob(pendingById.get(delta.id));
    });
  }
});
