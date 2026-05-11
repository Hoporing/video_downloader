const SERVER = 'http://127.0.0.1:5000';

const $ = (id) => document.getElementById(id);

// ─────────────────────────────────────────────
// 초기화: 현재 탭 URL 자동 입력
// ─────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.url) {
    $('url-input').value = tab.url;
    if (_isVideoPageUrl(tab.url)) analyze();
  }

  $('btn-analyze').addEventListener('click', analyze);
  $('btn-download').addEventListener('click', download);
  $('btn-reset').addEventListener('click', reset);
});

// ─────────────────────────────────────────────
// 분석
// ─────────────────────────────────────────────

let _formats = [];
let _referer = '';
let _cookies = '';

async function analyze() {
  const url = $('url-input').value.trim();
  if (!url.startsWith('http')) { showMsg('올바른 URL을 입력하세요.', 'error'); return; }

  setAnalyzeLoading(true);
  showMsg('', '');
  $('section-formats').style.display = 'none';

  try {
    _referer = url;
    _cookies = await getCookies(url);

    const res = await fetch(`${SERVER}/ytdlp-analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ page_url: url, referer: _referer, cookies: _cookies }),
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    if (!data.formats?.length) throw new Error('다운로드 가능한 형식을 찾지 못했습니다.');

    _formats = data.formats;
    renderFormats(data.formats, data.title);
    $('section-formats').style.display = 'block';
  } catch (e) {
    showMsg(e.message, 'error');
  } finally {
    setAnalyzeLoading(false);
  }
}

function renderFormats(formats, title) {
  const list = $('format-list');
  list.innerHTML = '';

  formats.forEach((f, i) => {
    const label = document.createElement('label');
    label.className = 'format-item';

    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = 'fmt';
    radio.value = i;
    if (i === 0) radio.checked = true;

    const span = document.createElement('span');
    span.className = 'format-label';
    span.textContent = f.label;

    if (f.fps && f.fps > 30) {
      const fps = document.createElement('span');
      fps.className = 'format-fps';
      fps.textContent = ` ${f.fps}fps`;
      span.appendChild(fps);
    }

    label.append(radio, span);
    list.appendChild(label);
  });

  $('filename-input').value = sanitizeFilename(title || 'video');
}

// ─────────────────────────────────────────────
// 다운로드
// ─────────────────────────────────────────────

async function download() {
  const idx = parseInt(document.querySelector('input[name="fmt"]:checked')?.value ?? '0', 10);
  const fmt = _formats[idx];
  if (!fmt) return;

  const pageUrl = $('url-input').value.trim();
  const filename = $('filename-input').value.trim() || 'video';

  $('btn-download').disabled = true;
  $('btn-reset').disabled = true;
  showProgress(true, true);
  showMsg('다운로드 시작 중...', 'info');

  try {
    // Step 1: 다운로드 job 시작
    const res = await fetch(`${SERVER}/ytdlp-download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        page_url: pageUrl,
        format_id: fmt.format_id,
        filename,
        referer: _referer,
        cookies: _cookies,
      }),
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      throw new Error(err.error || `HTTP ${res.status}`);
    }

    const { job_id } = await res.json();

    // background에 위임 (팝업 닫혀도 다운 계속, tabId로 content.js chip 표시)
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    chrome.runtime.sendMessage({ action: 'START_YTDLP_JOB', job_id, filename, tabId: activeTab?.id });

    // 팝업 열려있는 동안 진행률 표시 (UI 전용)
    await new Promise((resolve, reject) => {
      function poll() {
        fetch(`${SERVER}/ytdlp-status/${job_id}`)
          .then((r) => r.json())
          .then((data) => {
            if (data.status === 'done' || data.status === 'error') {
              if (data.status === 'error') reject(new Error(data.error || '다운로드 실패'));
              else resolve();
            } else {
              const pct = data.pct || 0;
              showProgress(true, pct === 0);
              if (pct > 0) setProgress(pct, `[서버] ${data.label || pct + '%'}`);
              else $('progress-label').textContent = `[서버] ${data.label || '처리 중...'}`;
              setTimeout(poll, 700);
            }
          })
          .catch(reject);
      }
      poll();
    });

    showProgress(false);
    showMsg('다운로드 시작됨 — Chrome 다운로드 바 확인', 'ok');
  } catch (e) {
    showProgress(false);
    showMsg(e.message, 'error');
  } finally {
    $('btn-download').disabled = false;
    $('btn-reset').disabled = false;
  }
}

// ─────────────────────────────────────────────
// UI helpers
// ─────────────────────────────────────────────

function reset() {
  $('section-formats').style.display = 'none';
  showMsg('', '');
  showProgress(false);
  _formats = [];
}

function setAnalyzeLoading(on) {
  const btn = $('btn-analyze');
  btn.disabled = on;
  btn.innerHTML = on ? '<span class="spinner"></span>' : '분석';
}

function showMsg(text, type) {
  const el = $('msg');
  if (!text) { el.style.display = 'none'; return; }
  el.className = type;
  el.textContent = text;
  el.style.display = 'block';
}

function showProgress(visible, indeterminate = false) {
  $('section-progress').style.display = visible ? 'block' : 'none';
  const fill = $('progress-fill');
  if (indeterminate) {
    fill.classList.add('indeterminate');
    fill.style.width = '0%';
    $('progress-label').textContent = '처리 중...';
  } else {
    fill.classList.remove('indeterminate');
  }
}

function setProgress(pct, label) {
  $('progress-fill').style.width = pct + '%';
  $('progress-label').textContent = label;
}

// ─────────────────────────────────────────────
// Utilities
// ─────────────────────────────────────────────

function _isVideoPageUrl(url) {
  return /youtube\.com\/(watch|shorts\/)|youtu\.be\/[^/]|tv\.naver\.com\/|kakaotv\.kakao\.com\/|vod\.kakao\.com\/|tving\.com\/|wavve\.com\//.test(url);
}

async function getCookies(url) {
  try {
    const { hostname } = new URL(url);
    const cookies = await chrome.cookies.getAll({ domain: hostname });
    return cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  } catch {
    return '';
  }
}

function sanitizeFilename(name) {
  return name.replace(/[\\/:*?"<>|]/g, '_').slice(0, 80) || 'video';
}

function formatBytes(bytes) {
  if (bytes >= 1073741824) return (bytes / 1073741824).toFixed(1) + ' GB';
  if (bytes >= 1048576)    return (bytes / 1048576).toFixed(1) + ' MB';
  return (bytes / 1024).toFixed(0) + ' KB';
}
