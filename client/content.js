const SERVER = 'http://127.0.0.1:5000';

// 마지막 우클릭 요소 추적
let _lastRightClicked = null;
document.addEventListener('contextmenu', (e) => { _lastRightClicked = e.target; }, true);


// ─────────────────────────────────────────────
// background.js 메시지 수신
// ─────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  switch (msg.action) {
    case 'EXTRACT_VIDEO_URL':
      sendResponse({ url: _extractVideoUrl() });
      break;

    case 'SHOW_LOADING':
      _showLoading();
      break;

    case 'SHOW_MODAL':
      _showModal(msg);
      break;

    case 'SHOW_ERROR':
      _hideLoading();
      _showError(msg.message);
      break;

    case 'DOWNLOAD_DONE':
      _closeModal();
      break;

    case 'YTDLP_JOB_UPDATE':
      _handleJobUpdate(msg.job);
      break;
  }
  return true;
});


// ─────────────────────────────────────────────
// URL 추출 (Path B fallback)
// ─────────────────────────────────────────────

function _extractVideoUrl() {
  const el = _lastRightClicked;
  if (!el) return null;

  // 클릭된 요소 또는 조상 <a> 탐색
  const anchor = el.closest('a[href]');
  if (anchor) {
    const href = anchor.href;
    if (_isVideoPageUrl(href)) return href;
  }

  // 주변 <a> 링크 탐색 (YouTube 썸네일 등은 img를 <a>가 감싸지 않는 경우 있음)
  const rect = el.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  for (const candidate of document.elementsFromPoint(cx, cy)) {
    if (candidate.tagName === 'A' && _isVideoPageUrl(candidate.href)) {
      return candidate.href;
    }
  }

  return null;
}

function _isVideoPageUrl(url) {
  return /youtube\.com\/(watch|shorts\/)|youtu\.be\/[^/]|tv\.naver\.com\/|kakaotv\.kakao\.com\/|vod\.kakao\.com\/|tving\.com\/|wavve\.com\//.test(url);
}


// ─────────────────────────────────────────────
// Loading 스피너
// ─────────────────────────────────────────────

function _showLoading() {
  _removeById('vdl-loading');
  const el = document.createElement('div');
  el.id = 'vdl-loading';
  el.innerHTML = '<div class="vdl-spinner"></div><span>영상 정보 분석 중...</span>';
  document.body.appendChild(el);
}

function _hideLoading() {
  _removeById('vdl-loading');
}


// ─────────────────────────────────────────────
// 해상도 선택 모달
// ─────────────────────────────────────────────

let _modalData = null;

function _showModal(msg) {
  _hideLoading();
  _removeById('vdl-overlay');
  _modalData = msg;

  const qualities = msg.qualities || [];
  const defaultTitle = msg.title || '';

  const overlay = _el('div', { id: 'vdl-overlay' });
  const modal   = _el('div', { id: 'vdl-modal' });

  // 제목
  const heading = _el('h3', {}, '해상도 선택');
  modal.appendChild(heading);

  // 파일명 입력
  const filenameWrap = _el('div', { className: 'vdl-row' });
  const filenameLabel = _el('label', {}, '파일명');
  const filenameInput = _el('input', { type: 'text', id: 'vdl-filename', placeholder: '파일명' });
  filenameInput.value = _sanitizeFilename(defaultTitle);
  filenameWrap.append(filenameLabel, filenameInput);
  modal.appendChild(filenameWrap);

  // 해상도 목록
  const list = _el('div', { className: 'vdl-quality-list' });
  qualities.forEach((q, i) => {
    const label = _el('label', { className: 'vdl-quality-item' });
    const radio = _el('input', { type: 'radio', name: 'vdl-q', value: i });
    if (i === 0) radio.checked = true;
    const text = _el('span', {}, q.label + (q.fps && q.fps > 30 ? ` ${q.fps}fps` : ''));
    label.append(radio, text);
    list.appendChild(label);
  });
  modal.appendChild(list);

  // 진행률 바 (숨김 상태)
  const progress = _el('div', { id: 'vdl-progress', className: 'vdl-hidden' });
  const progressBar = _el('div', { id: 'vdl-progress-bar' });
  const progressLabel = _el('span', { id: 'vdl-progress-label' }, '처리 중...');
  progress.append(progressBar, progressLabel);
  modal.appendChild(progress);

  // 버튼
  const btnRow = _el('div', { className: 'vdl-btn-row' });
  const dlBtn  = _el('button', { id: 'vdl-dl-btn', className: 'vdl-btn-primary' }, '다운로드');
  const cancel = _el('button', { className: 'vdl-btn-cancel' }, '취소');

  dlBtn.onclick = _onDownloadClick;
  cancel.onclick = _closeModal;
  btnRow.append(dlBtn, cancel);
  modal.appendChild(btnRow);

  overlay.appendChild(modal);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) _closeModal(); });
  document.body.appendChild(overlay);
}

function _onDownloadClick() {
  if (!_modalData) return;

  const idx = parseInt(document.querySelector('input[name="vdl-q"]:checked')?.value ?? '0', 10);
  const quality = (_modalData.qualities || [])[idx];
  if (!quality) return;

  const filename = document.getElementById('vdl-filename')?.value?.trim() || 'video';

  const params = {
    path: _modalData.path,
    filename,
    cookies: _modalData.cookies,
    referer: _modalData.referer,
  };

  if (_modalData.path === 'B') {
    params.pageUrl  = _modalData.pageUrl;
    params.formatId = quality.format_id;
  } else {
    params.manifestUrl  = quality.url;
    params.manifestType = quality.type || 'hls';
  }

  _doDownload(params);
}

async function _doDownload(params) {
  const dlBtn = document.getElementById('vdl-dl-btn');
  const progress = document.getElementById('vdl-progress');
  const progressBar = document.getElementById('vdl-progress-bar');
  const progressLabel = document.getElementById('vdl-progress-label');

  if (dlBtn) dlBtn.disabled = true;
  if (progress) progress.classList.remove('vdl-hidden');

  try {
    if (params.path === 'B') {
      await _doDownloadYtdlp(params, progressBar, progressLabel);
    } else {
      await _doDownloadManifest(params, progressBar, progressLabel);
    }
    _closeModal();
  } catch (e) {
    if (progress) progress.classList.add('vdl-hidden');
    if (dlBtn) dlBtn.disabled = false;
    _showError(`다운로드 실패: ${e.message}`);
  }
}

// Path B: job 방식 (yt-dlp)
async function _doDownloadYtdlp(params, progressBar, progressLabel) {
  // Step 1: job 시작
  const startRes = await fetch(`${SERVER}/ytdlp-download`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      page_url: params.pageUrl,
      format_id: params.formatId,
      filename: params.filename,
      cookies: params.cookies,
      referer: params.referer,
    }),
  });
  if (!startRes.ok) {
    const err = await startRes.json().catch(() => ({ error: `HTTP ${startRes.status}` }));
    throw new Error(err.error || `HTTP ${startRes.status}`);
  }
  const { job_id } = await startRes.json();

  // background에 위임 (모달 닫혀도 다운 계속)
  chrome.runtime.sendMessage({ action: 'START_YTDLP_JOB', job_id, filename: params.filename });

  // 진행률 표시 — 모달 닫히면 자동으로 chip으로 전환
  await new Promise((resolve, reject) => {
    function poll() {
      if (!document.getElementById('vdl-overlay')) {
        resolve();
        return;
      }
      fetch(`${SERVER}/ytdlp-status/${job_id}`)
        .then((r) => r.json())
        .then((data) => {
          if (data.status === 'done' || data.status === 'error') {
            if (data.status === 'error') reject(new Error(data.error || '다운로드 실패'));
            else resolve();
          } else {
            const pct = data.pct || 0;
            _setProgress(progressBar, progressLabel, pct,
              pct > 0 ? `[서버] ${data.label || pct + '%'}` : (data.label || '처리 중...'));
            setTimeout(poll, 700);
          }
        })
        .catch(reject);
    }
    poll();
  });
}

// ─────────────────────────────────────────────
// Chip 컨테이너 (다운로드 진행 상태, 복수 지원)
// ─────────────────────────────────────────────

const _chipJobs = {};

function _handleJobUpdate(job) {
  if (!job?.job_id) return;
  if (job.status === 'done' || job.status === 'downloading') {
    _chipJobs[job.job_id] = { ...(_chipJobs[job.job_id] || {}), ...job, _done: true };
    _renderChips();
    setTimeout(() => { delete _chipJobs[job.job_id]; _renderChips(); }, 3000);
  } else if (job.status === 'error') {
    _chipJobs[job.job_id] = { ...(_chipJobs[job.job_id] || {}), ...job, _error: true };
    _renderChips();
    setTimeout(() => { delete _chipJobs[job.job_id]; _renderChips(); }, 5000);
  } else {
    _chipJobs[job.job_id] = { ...(_chipJobs[job.job_id] || {}), ...job };
    _renderChips();
  }
}

function _renderChips() {
  let container = document.getElementById('vdl-chip-container');
  const jobs = Object.values(_chipJobs);

  if (!jobs.length) {
    container?.remove();
    return;
  }

  if (!container) {
    container = _el('div', { id: 'vdl-chip-container' });
    document.body.appendChild(container);
  }

  // Remove chips whose jobs are gone
  container.querySelectorAll('.vdl-dl-chip').forEach((el) => {
    if (!_chipJobs[el.dataset.jobId]) el.remove();
  });

  // Add or update each job chip
  jobs.forEach((job) => {
    let chip = container.querySelector(`.vdl-dl-chip[data-job-id="${job.job_id}"]`);
    if (!chip) {
      chip = _buildChip(job.job_id, job.filename);
      container.appendChild(chip);
    }
    _updateChipDisplay(chip, job);
  });
}

function _buildChip(job_id, filename) {
  const chip = _el('div', { className: 'vdl-dl-chip' });
  chip.dataset.jobId = job_id;

  const row = _el('div', { className: 'vdl-chip-row' });
  const nameEl = _el('span', { className: 'vdl-chip-name' });
  nameEl.textContent = filename || '';
  const pctEl = _el('span', { className: 'vdl-chip-pct' }, '처리 중...');
  row.append(nameEl, pctEl);

  const track = _el('div', { className: 'vdl-chip-track' });
  const fill  = _el('div', { className: 'vdl-chip-fill' });
  track.appendChild(fill);
  chip.append(row, track);
  return chip;
}

function _updateChipDisplay(chip, job) {
  const pctEl  = chip.querySelector('.vdl-chip-pct');
  const fillEl = chip.querySelector('.vdl-chip-fill');

  if (job._done || job.status === 'downloading') {
    if (pctEl) pctEl.textContent = '완료';
    if (fillEl) { fillEl.style.animation = 'none'; fillEl.style.width = '100%'; }
  } else if (job._error || job.status === 'error') {
    if (pctEl) pctEl.textContent = '실패';
  } else {
    const pct = job.pct || 0;
    if (pctEl) pctEl.textContent = pct > 0 ? `${pct.toFixed(1)}%` : (job.label || '처리 중...');
    if (fillEl && pct > 0) { fillEl.style.animation = 'none'; fillEl.style.width = pct + '%'; }
  }
}

// Path A: manifest 직접 스트림
async function _doDownloadManifest(params, progressBar, progressLabel) {
  const res = await fetch(`${SERVER}/download`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      manifest_url: params.manifestUrl,
      manifest_type: params.manifestType,
      filename: params.filename,
      cookies: params.cookies,
      referer: params.referer,
    }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    throw new Error(err.error || `HTTP ${res.status}`);
  }
  const chunks = await _readStream(res, progressBar, progressLabel, '');
  _triggerDownload(chunks, params.filename + '.mp4');
}


function _setProgress(bar, label, pct, text) {
  if (!bar) return;
  if (pct > 0) {
    bar.style.animation = 'none';
    bar.style.width = pct + '%';
  } else {
    bar.style.animation = '';
    bar.style.width = '0%';
  }
  if (label) label.textContent = text;
}

async function _readStream(res, progressBar, progressLabel, prefix) {
  const contentLength = parseInt(res.headers.get('Content-Length') || '0', 10);
  if (contentLength > 0 && progressBar) {
    progressBar.style.animation = 'none';
  }
  const reader = res.body.getReader();
  const chunks = [];
  let received = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    if (contentLength > 0) {
      const pct = Math.round((received / contentLength) * 100);
      const tag = prefix ? `${prefix} ` : '';
      _setProgress(progressBar, progressLabel, pct,
        `${tag}${pct}% (${_fmtBytes(received)} / ${_fmtBytes(contentLength)})`);
    }
  }
  return chunks;
}

function _triggerDownload(chunks, filename) {
  const blob = new Blob(chunks, { type: 'video/mp4' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function _fmtBytes(b) {
  if (b >= 1073741824) return (b / 1073741824).toFixed(1) + ' GB';
  if (b >= 1048576)    return (b / 1048576).toFixed(1) + ' MB';
  return (b / 1024).toFixed(0) + ' KB';
}

function _closeModal() {
  _removeById('vdl-overlay');
  _modalData = null;
}


// ─────────────────────────────────────────────
// 에러 알림
// ─────────────────────────────────────────────

function _showError(message) {
  _removeById('vdl-toast');
  const toast = _el('div', { id: 'vdl-toast' }, message);
  document.body.appendChild(toast);
  setTimeout(() => _removeById('vdl-toast'), 4000);
}


// ─────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────

function _el(tag, attrs = {}, text) {
  const el = document.createElement(tag);
  Object.entries(attrs).forEach(([k, v]) => {
    if (k === 'className') el.className = v;
    else el.setAttribute(k, v);
  });
  if (text !== undefined) el.textContent = text;
  return el;
}

function _removeById(id) {
  document.getElementById(id)?.remove();
}

function _sanitizeFilename(name) {
  return name.replace(/[\\/:*?"<>|]/g, '_').slice(0, 80) || 'video';
}
