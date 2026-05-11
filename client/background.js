const SERVER = 'http://127.0.0.1:5000';

// ─────────────────────────────────────────────
// Manifest URL 감지 및 저장
// ─────────────────────────────────────────────

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (_isManifestUrl(details.url)) {
      const key = `${details.tabId}_${details.frameId}`;
      chrome.storage.session.get({ manifests: {} }, (data) => {
        data.manifests[key] = {
          url: details.url,
          type: _detectType(details.url),
          tabId: details.tabId,
          frameId: details.frameId,
          timestamp: Date.now(),
        };
        chrome.storage.session.set(data);
      });
    }
  },
  { urls: ['<all_urls>'] }
);

function _isManifestUrl(url) {
  return ['.m3u8', '.mpd', '/manifest', 'index.m3u8'].some((p) => url.includes(p))
    && !url.includes('google')    // Google Analytics 등 오탐 제외
    && !url.includes('doubleclick');
}

function _detectType(url) {
  if (url.includes('.m3u8') || url.includes('m3u8')) return 'hls';
  if (url.includes('.mpd') || url.includes('manifest')) return 'dash';
  return 'hls';
}

function _findLatestForTab(manifests, tabId) {
  const entries = Object.entries(manifests)
    .filter(([k]) => k.startsWith(`${tabId}_`))
    .sort(([, a], [, b]) => b.timestamp - a.timestamp);
  return entries[0]?.[1] ?? null;
}


// ─────────────────────────────────────────────
// Context Menu 등록
// ─────────────────────────────────────────────

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: 'vdl-download',
    title: '영상 다운로드',
    contexts: ['video', 'link', 'image'],
  });
});


// ─────────────────────────────────────────────
// Context Menu 클릭 → Path A / Path B 분기
// ─────────────────────────────────────────────

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== 'vdl-download') return;

  const key = `${tab.id}_${info.frameId ?? 0}`;
  chrome.storage.session.get({ manifests: {} }, async (data) => {
    const manifest = data.manifests[key] ?? _findLatestForTab(data.manifests, tab.id);

    if (manifest) {
      // 감지된 스트림 URL 있음 → Path A
      await _handleManifestPath(manifest, tab);
    } else {
      // 없음 → Path B (링크 우클릭이면 linkUrl, 아니면 현재 탭 URL)
      _handleYtdlpPath(info.linkUrl || tab.url, tab);
    }
  });
});


// ─────────────────────────────────────────────
// Path A: Manifest → /analyze → SHOW_MODAL
// ─────────────────────────────────────────────

async function _handleManifestPath(manifest, tab) {
  _sendToContent(tab.id, { action: 'SHOW_LOADING' });

  try {
    const cookies = await _getCookies(tab.url);
    const res = await fetch(`${SERVER}/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manifest_url: manifest.url,
        manifest_type: manifest.type,
        referer: tab.url,
        cookies,
      }),
    });

    if (!res.ok) throw new Error((await res.json()).error || `HTTP ${res.status}`);

    const qualities = await res.json();
    _sendToContent(tab.id, {
      action: 'SHOW_MODAL',
      path: 'A',
      qualities,
      manifestInfo: manifest,
      referer: tab.url,
      cookies,
    });
  } catch (e) {
    _sendToContent(tab.id, { action: 'SHOW_ERROR', message: `분석 실패: ${e.message}` });
  }
}


// ─────────────────────────────────────────────
// Path B: yt-dlp → /ytdlp-analyze → SHOW_MODAL
// ─────────────────────────────────────────────

async function _handleYtdlpPath(pageUrl, tab) {
  _sendToContent(tab.id, { action: 'SHOW_LOADING' });

  try {
    const cookies = await _getCookies(pageUrl);
    const res = await fetch(`${SERVER}/ytdlp-analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ page_url: pageUrl, referer: tab.url, cookies }),
    });

    if (!res.ok) throw new Error((await res.json()).error || `HTTP ${res.status}`);

    const { formats, title } = await res.json();
    _sendToContent(tab.id, {
      action: 'SHOW_MODAL',
      path: 'B',
      qualities: formats.map((f) => ({ ...f, label: f.label })),
      pageUrl,
      title,
      referer: tab.url,
      cookies,
    });
  } catch (e) {
    _sendToContent(tab.id, { action: 'SHOW_ERROR', message: `분석 실패: ${e.message}` });
  }
}


// ─────────────────────────────────────────────
// yt-dlp Job 관리 (팝업/탭 닫혀도 지속)
// ─────────────────────────────────────────────

const _bgJobs = {};

// 서비스 워커 재시작 시 session storage에서 진행 중이던 job 복원
chrome.storage.session.get({ bgJobs: {} }, ({ bgJobs }) => {
  Object.values(bgJobs).forEach((job) => {
    if (job.status === 'running') {
      _bgJobs[job.job_id] = job;
      _bgPollJob(job.job_id, job.filename, job.tabId);
    }
  });
});

function _persistJobs() {
  chrome.storage.session.set({ bgJobs: _bgJobs });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === 'START_YTDLP_JOB') {
    const { job_id, filename } = msg;
    // content.js에서 오면 sender.tab.id, popup에서 오면 msg.tabId
    const tabId = sender.tab?.id ?? msg.tabId ?? null;
    _bgJobs[job_id] = { job_id, status: 'running', pct: 0, label: '처리 중...', filename, tabId, error: null };
    _persistJobs();
    _bgPollJob(job_id, filename, tabId);
    sendResponse({ ok: true });
  } else if (msg.action === 'GET_YTDLP_JOBS') {
    sendResponse(Object.values(_bgJobs));
  }
  return true;
});

function _bgNotify(tabId, job) {
  if (tabId) _sendToContent(tabId, { action: 'YTDLP_JOB_UPDATE', job });
}

function _bgPollJob(job_id, filename, tabId) {
  fetch(`${SERVER}/ytdlp-status/${job_id}`)
    .then((r) => r.json())
    .then((data) => {
      const job = _bgJobs[job_id];
      if (!job) return;
      job.pct = data.pct || 0;
      job.label = data.label || '';
      if (data.status === 'done') {
        job.status = 'downloading';
        _persistJobs();
        _bgNotify(tabId, { job_id, status: 'downloading', filename });
        chrome.downloads.download(
          { url: `${SERVER}/ytdlp-file/${job_id}`, filename: filename + '.mp4', saveAs: true },
          () => {
            if (chrome.runtime.lastError) {
              job.status = 'error';
              job.error = chrome.runtime.lastError.message;
              _persistJobs();
              _bgNotify(tabId, { job_id, status: 'error', filename, error: job.error });
            } else {
              job.status = 'done';
              _persistJobs();
              _bgNotify(tabId, { job_id, status: 'done', filename });
              setTimeout(() => { delete _bgJobs[job_id]; _persistJobs(); }, 10000);
            }
          }
        );
      } else if (data.status === 'error') {
        job.status = 'error';
        job.error = data.error;
        _persistJobs();
        _bgNotify(tabId, { job_id, status: 'error', filename, error: job.error });
      } else {
        _bgNotify(tabId, { job_id, status: 'running', pct: job.pct, label: job.label, filename });
        setTimeout(() => _bgPollJob(job_id, filename, tabId), 700);
      }
    })
    .catch(() => {
      if (_bgJobs[job_id]?.status === 'running') {
        setTimeout(() => _bgPollJob(job_id, filename, tabId), 1000);
      }
    });
}


// ─────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────

async function _getCookies(url) {
  try {
    const parsed = new URL(url);
    const cookies = await chrome.cookies.getAll({ domain: parsed.hostname });
    return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  } catch {
    return '';
  }
}

function _sendToContent(tabId, message) {
  chrome.tabs.sendMessage(tabId, message).catch(() => {});
}
