import os
import re
import shutil
import tempfile
import threading
import time
import urllib.parse
import uuid

from flask import Flask, Response, jsonify, request, stream_with_context
from flask_cors import CORS

from downloader import (
    analyze_manifest,
    download_manifest,
    ytdlp_download,
    ytdlp_get_formats,
)

app = Flask(__name__)
# 서버가 127.0.0.1에만 바인딩되므로 외부 접근 불가 → origins 전체 허용 안전
CORS(app, resources={r'/*': {
    'origins': '*',
    'methods': ['GET', 'POST', 'OPTIONS'],
    'allow_headers': ['Content-Type'],
}})

_jobs: dict = {}
_jobs_lock = threading.Lock()

_TMP_DIR = tempfile.gettempdir()
_JOB_TTL = 10 * 60       # 완료 후 10분 안에 파일 요청 없으면 삭제
_MAX_CONCURRENT = 5       # 동시 yt-dlp job 상한
_job_semaphore = threading.Semaphore(_MAX_CONCURRENT)


def _cleanup_old_vdl_dirs():
    """서버 시작 시 이전 실행에서 남은 vdl_* 임시 폴더 정리."""
    for name in os.listdir(_TMP_DIR):
        if name.startswith('vdl_'):
            shutil.rmtree(os.path.join(_TMP_DIR, name), ignore_errors=True)


def _schedule_job_cleanup(job_id: str, tmp_dir: str):
    """완료/오류 job을 TTL 후 강제 정리. claimed 상태면 tmp_dir 삭제 건너뜀."""
    def _cleanup():
        time.sleep(_JOB_TTL)
        with _jobs_lock:
            job = _jobs.pop(job_id, None)
            claimed = job.get('claimed') if job else True  # 이미 팝된 경우도 claimed 취급
        if not claimed:
            shutil.rmtree(tmp_dir, ignore_errors=True)
    threading.Thread(target=_cleanup, daemon=True).start()


_cleanup_old_vdl_dirs()


@app.route('/health', methods=['GET'])
def health():
    return jsonify({'status': 'ok'})


# ─────────────────────────────────────────────
# PATH A: Manifest (HLS / DASH)
# ─────────────────────────────────────────────

@app.route('/analyze', methods=['POST'])
def analyze():
    data = request.json or {}
    manifest_url = data.get('manifest_url', '')
    if not manifest_url.startswith('http'):
        return jsonify({'error': 'Invalid manifest URL'}), 400

    headers = _build_headers(data.get('referer'), data.get('cookies'))
    manifest_type = data.get('manifest_type', 'auto')

    try:
        qualities = analyze_manifest(manifest_url, manifest_type, headers)
        return jsonify(qualities)
    except Exception as e:
        return jsonify({'error': str(e)}), 500


@app.route('/download', methods=['POST'])
def download():
    data = request.json or {}
    manifest_url = data.get('manifest_url', '')
    if not manifest_url.startswith('http'):
        return jsonify({'error': 'Invalid manifest URL'}), 400

    manifest_type = data.get('manifest_type', 'hls')
    filename = _safe_filename(data.get('filename', 'video'))
    headers = _build_headers(data.get('referer'), data.get('cookies'))

    tmp_dir = tempfile.mkdtemp(prefix='vdl_')
    output_path = os.path.join(tmp_dir, filename + '.mp4')

    try:
        download_manifest(manifest_url, manifest_type, headers, output_path)
        return _stream_file(output_path, filename + '.mp4', tmp_dir)
    except Exception as e:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        return jsonify({'error': str(e)}), 500


# ─────────────────────────────────────────────
# PATH B: yt-dlp
# ─────────────────────────────────────────────

@app.route('/ytdlp-analyze', methods=['POST'])
def ytdlp_analyze():
    data = request.json or {}
    page_url = data.get('page_url', '')
    if not page_url.startswith('http'):
        return jsonify({'error': 'Invalid URL'}), 400

    cookies = data.get('cookies', '')
    referer = data.get('referer', '')

    tmp_dir = tempfile.mkdtemp(prefix='vdl_')
    try:
        formats, title = ytdlp_get_formats(page_url, cookies, referer, tmp_dir)
        return jsonify({'formats': formats, 'title': title})
    except Exception as e:
        return jsonify({'error': str(e)}), 500
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


@app.route('/ytdlp-download', methods=['POST'])
def ytdlp_download_route():
    data = request.json or {}
    page_url = data.get('page_url', '')
    format_id = data.get('format_id', 'bestvideo+bestaudio')
    if not page_url.startswith('http'):
        return jsonify({'error': 'Invalid URL'}), 400

    filename = _safe_filename(data.get('filename', 'video'))
    cookies = data.get('cookies', '')
    referer = data.get('referer', '')

    tmp_dir = tempfile.mkdtemp(prefix='vdl_')
    output_path = os.path.join(tmp_dir, filename + '.mp4')
    job_id = str(uuid.uuid4())

    with _jobs_lock:
        _jobs[job_id] = {
            'status': 'running',
            'pct': 0,
            'label': '다운로드 준비 중...',
            'output_path': output_path,
            'filename': filename + '.mp4',
            'tmp_dir': tmp_dir,
            'error': None,
        }

    def run():
        if not _job_semaphore.acquire(blocking=True, timeout=0):
            with _jobs_lock:
                _jobs[job_id]['status'] = 'error'
                _jobs[job_id]['error'] = f'동시 다운로드 상한({_MAX_CONCURRENT}개) 초과'
            _schedule_job_cleanup(job_id, tmp_dir)
            return
        try:
            def on_progress(pct, label):
                with _jobs_lock:
                    _jobs[job_id]['pct'] = pct
                    _jobs[job_id]['label'] = label

            ytdlp_download(page_url, format_id, output_path, cookies, referer, tmp_dir, on_progress)

            actual_path = output_path
            if not os.path.exists(actual_path):
                candidates = [f for f in os.listdir(tmp_dir)
                              if f.endswith('.mp4') and 'cookies' not in f]
                if candidates:
                    actual_path = os.path.join(tmp_dir, candidates[0])

            with _jobs_lock:
                _jobs[job_id]['status'] = 'done'
                _jobs[job_id]['output_path'] = actual_path
                _jobs[job_id]['pct'] = 100
                _jobs[job_id]['label'] = '완료'
            _schedule_job_cleanup(job_id, tmp_dir)
        except Exception as e:
            with _jobs_lock:
                _jobs[job_id]['status'] = 'error'
                _jobs[job_id]['error'] = str(e)
            _schedule_job_cleanup(job_id, tmp_dir)
        finally:
            _job_semaphore.release()

    threading.Thread(target=run, daemon=True).start()
    return jsonify({'job_id': job_id})


@app.route('/ytdlp-status/<job_id>', methods=['GET'])
def ytdlp_status(job_id):
    with _jobs_lock:
        job = _jobs.get(job_id)
    if not job:
        return jsonify({'status': 'error', 'error': 'Job not found'}), 404
    return jsonify({
        'status': job['status'],
        'pct': job['pct'],
        'label': job['label'],
        'error': job['error'],
    })


@app.route('/ytdlp-file/<job_id>', methods=['GET'])
def ytdlp_file(job_id):
    with _jobs_lock:
        job = _jobs.pop(job_id, None)
        if job and job['status'] == 'done':
            job['claimed'] = True  # cleanup 타이머가 tmp_dir 건드리지 않도록
    if not job or job['status'] != 'done':
        return jsonify({'error': 'Job not ready or not found'}), 404
    return _stream_file(job['output_path'], job['filename'], job['tmp_dir'])


# ─────────────────────────────────────────────
# Helpers
# ─────────────────────────────────────────────

def _build_headers(referer, cookies):
    h = {
        'User-Agent': (
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) '
            'AppleWebKit/537.36 (KHTML, like Gecko) '
            'Chrome/124.0.0.0 Safari/537.36'
        )
    }
    if referer:
        h['Referer'] = referer
    if cookies:
        h['Cookie'] = cookies
    return h


def _safe_filename(name: str) -> str:
    return re.sub(r'[\\/:*?"<>|]', '_', name)[:100] or 'video'


def _stream_file(file_path: str, download_name: str, tmp_dir: str):
    file_size = os.path.getsize(file_path)

    def generate():
        with open(file_path, 'rb') as f:
            while chunk := f.read(65536):
                yield chunk
        shutil.rmtree(tmp_dir, ignore_errors=True)

    try:
        download_name.encode('latin-1')
        disposition = f'attachment; filename="{download_name}"'
    except (UnicodeEncodeError, UnicodeDecodeError):
        encoded = urllib.parse.quote(download_name.encode('utf-8'))
        disposition = f"attachment; filename*=UTF-8''{encoded}"

    return Response(
        stream_with_context(generate()),
        mimetype='video/mp4',
        headers={
            'Content-Disposition': disposition,
            'Content-Length': str(file_size),
            'X-Accel-Buffering': 'no',
        },
    )


if __name__ == '__main__':
    app.run(host='127.0.0.1', port=5000, debug=False, threaded=True)
