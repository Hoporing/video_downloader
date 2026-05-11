import asyncio
import os
import re
import subprocess
import tempfile
import xml.etree.ElementTree as ET
from urllib.parse import urljoin, urlparse

import aiohttp
import yt_dlp


# ─────────────────────────────────────────────
# PATH B: yt-dlp (Python API)
# ─────────────────────────────────────────────

def ytdlp_get_formats(page_url: str, cookies: str, referer: str, tmp_dir: str):
    ydl_opts = {
        'quiet': True,
        'no_warnings': True,
        'noplaylist': True,
    }
    cookie_file = _write_cookies_file(cookies, page_url, tmp_dir)
    if cookie_file:
        ydl_opts['cookiefile'] = cookie_file
    if referer:
        ydl_opts['http_headers'] = {'Referer': referer}

    with yt_dlp.YoutubeDL(ydl_opts) as ydl:
        info = ydl.extract_info(page_url, download=False)

    if not info:
        raise RuntimeError('영상 정보를 가져오지 못했습니다.')

    title = info.get('title', 'video')
    formats_raw = info.get('formats', [])

    audio_formats = [f for f in formats_raw if f.get('vcodec') == 'none' and f.get('acodec') != 'none']
    best_audio = max(audio_formats, key=lambda x: x.get('abr') or 0, default=None)

    seen: dict[int, dict] = {}
    for fmt in formats_raw:
        height = fmt.get('height')
        if not height or fmt.get('vcodec') == 'none':
            continue
        if height not in seen or (fmt.get('tbr') or 0) > (seen[height].get('tbr') or 0):
            seen[height] = fmt

    formats = []
    for height, fmt in sorted(seen.items(), reverse=True):
        fid = fmt['format_id']
        if fmt.get('acodec') == 'none' and best_audio:
            fid = f"{fid}+{best_audio['format_id']}"
        formats.append({
            'label': f'{height}p',
            'height': height,
            'format_id': fid,
            'fps': fmt.get('fps', 30),
        })

    return formats, title


def ytdlp_download(page_url: str, format_id: str, output_path: str,
                   cookies: str, referer: str, tmp_dir: str,
                   on_progress=None):
    def _progress_hook(d):
        if not on_progress or d.get('status') != 'downloading':
            return
        total = d.get('total_bytes') or d.get('total_bytes_estimate', 0)
        downloaded = d.get('downloaded_bytes', 0)
        if total > 0:
            pct = min(downloaded / total * 100, 99.9)
            parts = [f"{_fmt_bytes(downloaded)} / {_fmt_bytes(total)}"]
            speed = d.get('speed')
            if speed:
                parts.append(f"{_fmt_bytes(speed)}/s")
            eta = d.get('eta')
            if eta is not None:
                parts.append(f"ETA {_fmt_eta(eta)}")
            on_progress(pct, '  '.join(parts))

    ydl_opts = {
        'format': format_id,
        'outtmpl': output_path,
        'merge_output_format': 'mp4',
        'noplaylist': True,
        'quiet': True,
        'no_warnings': True,
        'progress_hooks': [_progress_hook],
    }
    cookie_file = _write_cookies_file(cookies, page_url, tmp_dir)
    if cookie_file:
        ydl_opts['cookiefile'] = cookie_file
    if referer:
        ydl_opts['http_headers'] = {'Referer': referer}

    with yt_dlp.YoutubeDL(ydl_opts) as ydl:
        ydl.download([page_url])

    if not os.path.exists(output_path):
        candidates = [f for f in os.listdir(tmp_dir)
                      if f.endswith('.mp4') and not f.endswith('cookies.txt')]
        if not candidates:
            raise RuntimeError('Output file not found after yt-dlp download')
        os.rename(os.path.join(tmp_dir, candidates[0]), output_path)


def _fmt_bytes(b):
    if not b:
        return '0B'
    if b >= 1073741824:
        return f'{b / 1073741824:.1f}GB'
    if b >= 1048576:
        return f'{b / 1048576:.1f}MB'
    return f'{b / 1024:.0f}KB'


def _fmt_eta(seconds):
    m, s = divmod(int(seconds), 60)
    if m >= 60:
        h, m = divmod(m, 60)
        return f'{h}:{m:02d}:{s:02d}'
    return f'{m:02d}:{s:02d}'


def _write_cookies_file(cookies_str: str, page_url: str, tmp_dir: str):
    if not cookies_str:
        return None
    domain = urlparse(page_url).netloc
    path = os.path.join(tmp_dir, 'cookies.txt')
    with open(path, 'w', encoding='utf-8') as f:
        f.write('# Netscape HTTP Cookie File\n')
        for cookie in cookies_str.split(';'):
            cookie = cookie.strip()
            if '=' in cookie:
                name, _, value = cookie.partition('=')
                if name.strip():
                    f.write(f'.{domain}\tTRUE\t/\tFALSE\t0\t{name.strip()}\t{value.strip()}\n')
    return path


# ─────────────────────────────────────────────
# PATH A: Manifest (HLS / DASH)
# ─────────────────────────────────────────────

def analyze_manifest(manifest_url: str, manifest_type: str, headers: dict) -> list:
    return asyncio.run(_analyze_async(manifest_url, manifest_type, headers))


async def _analyze_async(manifest_url, manifest_type, headers):
    async with aiohttp.ClientSession(headers=headers) as session:
        async with session.get(manifest_url, timeout=aiohttp.ClientTimeout(total=15)) as resp:
            content = await resp.text()

    if manifest_type == 'auto':
        manifest_type = _detect_type(manifest_url, content)

    if manifest_type == 'hls':
        return _parse_hls_master(content, manifest_url)
    if manifest_type == 'dash':
        return _parse_dash_mpd(content, manifest_url)
    raise ValueError(f'Unknown manifest type: {manifest_type}')


def download_manifest(manifest_url: str, manifest_type: str, headers: dict, output_path: str):
    asyncio.run(_download_async(manifest_url, manifest_type, headers, output_path))


async def _download_async(manifest_url, manifest_type, headers, output_path):
    if manifest_type == 'hls':
        await _download_hls(manifest_url, headers, output_path)
    else:
        await _download_dash(manifest_url, headers, output_path)


def _detect_type(url: str, content: str) -> str:
    if '.m3u8' in url or '#EXTM3U' in content:
        return 'hls'
    if '.mpd' in url or '<MPD' in content:
        return 'dash'
    return 'hls'


# ── HLS ──────────────────────────────────────

def _parse_hls_master(content: str, base_url: str) -> list:
    qualities = []
    lines = content.splitlines()
    i = 0
    while i < len(lines):
        line = lines[i].strip()
        if line.startswith('#EXT-X-STREAM-INF:'):
            attrs = _parse_hls_attrs(line[len('#EXT-X-STREAM-INF:'):])
            if i + 1 < len(lines):
                uri = lines[i + 1].strip()
                if uri and not uri.startswith('#'):
                    bw = int(attrs.get('BANDWIDTH', 0))
                    res = attrs.get('RESOLUTION', '')
                    height = int(res.split('x')[1]) if 'x' in res else 0
                    qualities.append({
                        'label': f'{height}p' if height else f'{bw // 1000}k',
                        'bandwidth': bw,
                        'resolution': res,
                        'url': urljoin(base_url, uri),
                        'type': 'hls',
                    })
                i += 1
        i += 1

    qualities.sort(key=lambda x: x['bandwidth'], reverse=True)

    if not qualities:
        qualities = [{'label': 'Default', 'bandwidth': 0, 'url': base_url, 'type': 'hls'}]

    return qualities


def _parse_hls_attrs(s: str) -> dict:
    attrs = {}
    for m in re.finditer(r'([A-Z\-]+)=("(?:[^"]*)"|[^,]*)', s):
        attrs[m.group(1)] = m.group(2).strip('"')
    return attrs


async def _download_hls(playlist_url: str, headers: dict, output_path: str):
    tmp_dir = os.path.dirname(output_path)

    async with aiohttp.ClientSession(headers=headers) as session:
        async with session.get(playlist_url, timeout=aiohttp.ClientTimeout(total=15)) as resp:
            playlist = await resp.text()

        enc = _parse_hls_encryption(playlist)
        key_data = None
        if enc:
            async with session.get(enc['URI'], timeout=aiohttp.ClientTimeout(total=10)) as kr:
                key_data = await kr.read()
            iv = bytes.fromhex(enc.get('IV', '0' * 32).lstrip('0x').zfill(32))
        else:
            iv = None

        segments = _parse_media_playlist(playlist, playlist_url)
        sem = asyncio.Semaphore(8)
        seg_paths = [os.path.join(tmp_dir, f'seg_{i:06d}.ts') for i in range(len(segments))]

        tasks = [_dl_segment(session, url, path, sem, key_data, iv)
                 for url, path in zip(segments, seg_paths)]
        await asyncio.gather(*tasks)

    concat_file = os.path.join(tmp_dir, 'concat.txt')
    with open(concat_file, 'w', encoding='utf-8') as f:
        for p in seg_paths:
            f.write(f"file '{p}'\n")

    subprocess.run([
        'ffmpeg', '-y', '-f', 'concat', '-safe', '0',
        '-i', concat_file, '-c', 'copy', '-movflags', '+faststart',
        output_path,
    ], check=True, capture_output=True)


def _parse_media_playlist(content: str, base_url: str) -> list:
    segs = []
    lines = content.splitlines()
    i = 0
    while i < len(lines):
        line = lines[i].strip()
        if line.startswith('#EXTINF:'):
            if i + 1 < len(lines):
                uri = lines[i + 1].strip()
                if uri and not uri.startswith('#'):
                    segs.append(urljoin(base_url, uri))
                i += 1
        i += 1
    return segs


def _parse_hls_encryption(content: str):
    for line in content.splitlines():
        if line.startswith('#EXT-X-KEY:'):
            attrs = _parse_hls_attrs(line[len('#EXT-X-KEY:'):])
            if attrs.get('METHOD') == 'AES-128':
                return attrs
    return None


async def _dl_segment(session, url: str, path: str, sem: asyncio.Semaphore,
                      key_data, iv, retries=3):
    async with sem:
        for attempt in range(retries):
            try:
                async with session.get(url, timeout=aiohttp.ClientTimeout(total=30)) as resp:
                    resp.raise_for_status()
                    data = await resp.read()
                if key_data:
                    from Crypto.Cipher import AES
                    cipher = AES.new(key_data, AES.MODE_CBC, iv or b'\x00' * 16)
                    data = cipher.decrypt(data)
                with open(path, 'wb') as f:
                    f.write(data)
                return
            except Exception:
                if attempt == retries - 1:
                    raise
                await asyncio.sleep(2 ** attempt)


# ── DASH ─────────────────────────────────────

def _parse_dash_mpd(content: str, base_url: str) -> list:
    content = re.sub(r' xmlns(?::[a-z]+)?="[^"]+"', '', content)
    root = ET.fromstring(content)
    qualities = []

    for period in root.findall('.//Period'):
        for adaptation in period.findall('AdaptationSet'):
            ct = adaptation.get('contentType', '') + adaptation.get('mimeType', '')
            if 'video' not in ct:
                continue
            for rep in adaptation.findall('Representation'):
                w = int(rep.get('width', 0))
                h = int(rep.get('height', 0))
                bw = int(rep.get('bandwidth', 0))
                qualities.append({
                    'label': f'{h}p' if h else f'{bw // 1000}k',
                    'bandwidth': bw,
                    'resolution': f'{w}x{h}',
                    'url': base_url,
                    'rep_id': rep.get('id', ''),
                    'type': 'dash',
                })

    qualities.sort(key=lambda x: x['bandwidth'], reverse=True)
    return qualities


async def _download_dash(mpd_url: str, headers: dict, output_path: str):
    tmp_dir = os.path.dirname(output_path)

    async with aiohttp.ClientSession(headers=headers) as session:
        async with session.get(mpd_url, timeout=aiohttp.ClientTimeout(total=15)) as resp:
            mpd_content = await resp.text()

        video_urls, audio_urls = _parse_dash_segments(mpd_content, mpd_url)

        sem = asyncio.Semaphore(8)
        video_dir = os.path.join(tmp_dir, 'v')
        audio_dir = os.path.join(tmp_dir, 'a')
        os.makedirs(video_dir, exist_ok=True)
        os.makedirs(audio_dir, exist_ok=True)

        vtasks = [_dl_segment(session, u, os.path.join(video_dir, f'{i:06d}'), sem, None, None)
                  for i, u in enumerate(video_urls)]
        atasks = [_dl_segment(session, u, os.path.join(audio_dir, f'{i:06d}'), sem, None, None)
                  for i, u in enumerate(audio_urls)]
        await asyncio.gather(*vtasks, *atasks)

    video_raw = os.path.join(tmp_dir, 'video_raw.mp4')
    audio_raw = os.path.join(tmp_dir, 'audio_raw.m4a')
    _concat_binary(sorted(os.path.join(video_dir, f) for f in os.listdir(video_dir)), video_raw)
    _concat_binary(sorted(os.path.join(audio_dir, f) for f in os.listdir(audio_dir)), audio_raw)

    subprocess.run([
        'ffmpeg', '-y',
        '-i', video_raw, '-i', audio_raw,
        '-c:v', 'copy', '-c:a', 'aac',
        '-movflags', '+faststart',
        output_path,
    ], check=True, capture_output=True)


def _concat_binary(files, output):
    with open(output, 'wb') as out:
        for f in files:
            with open(f, 'rb') as src:
                out.write(src.read())


def _parse_dash_segments(mpd_content: str, mpd_url: str):
    content = re.sub(r' xmlns(?::[a-z]+)?="[^"]+"', '', mpd_content)
    root = ET.fromstring(content)
    base = _mpd_base_url(mpd_url, root)

    video_urls: list = []
    audio_urls: list = []

    for period in root.findall('.//Period'):
        duration = _iso_duration(period.get('duration', ''))
        for adaptation in period.findall('AdaptationSet'):
            ct = adaptation.get('contentType', '') + adaptation.get('mimeType', '')
            is_video = 'video' in ct
            is_audio = 'audio' in ct
            if not (is_video or is_audio):
                continue

            reps = adaptation.findall('Representation')
            rep = max(reps, key=lambda r: int(r.get('bandwidth', 0)))
            urls = _dash_segment_urls(rep, adaptation, base, duration)

            if is_video:
                video_urls = urls
            else:
                audio_urls = urls

    return video_urls, audio_urls


def _dash_segment_urls(rep, adaptation, base_url, duration) -> list:
    tmpl = rep.find('SegmentTemplate') or adaptation.find('SegmentTemplate')
    if tmpl is not None:
        return _from_segment_template(tmpl, rep, base_url, duration)

    seg_list = rep.find('SegmentList')
    if seg_list is not None:
        urls = []
        init = seg_list.find('Initialization')
        if init is not None:
            urls.append(urljoin(base_url, init.get('sourceURL', '')))
        for s in seg_list.findall('SegmentURL'):
            urls.append(urljoin(base_url, s.get('media', '')))
        return urls

    bu = rep.find('BaseURL')
    if bu is not None:
        return [urljoin(base_url, bu.text.strip())]
    return []


def _from_segment_template(tmpl, rep, base_url, duration) -> list:
    media = tmpl.get('media', '')
    init = tmpl.get('initialization', '')
    timescale = int(tmpl.get('timescale', 1))
    start = int(tmpl.get('startNumber', 1))
    rep_id = rep.get('id', '')
    bw = rep.get('bandwidth', '')

    def substitute(tpl, num, t):
        return tpl.replace('$RepresentationID$', rep_id) \
                  .replace('$Bandwidth$', bw) \
                  .replace('$Number$', str(num)) \
                  .replace('$Time$', str(t))

    urls = []
    if init:
        urls.append(urljoin(base_url, substitute(init, start, 0)))

    timeline = tmpl.find('SegmentTimeline')
    if timeline is not None:
        num = start
        t = 0
        for s in timeline.findall('S'):
            if 't' in s.attrib:
                t = int(s.get('t'))
            d = int(s.get('d', 0))
            for _ in range(int(s.get('r', 0)) + 1):
                urls.append(urljoin(base_url, substitute(media, num, t)))
                num += 1
                t += d
    else:
        seg_dur = int(tmpl.get('duration', 0))
        if seg_dur and duration:
            total = int(duration * timescale / seg_dur) + 1
            for i in range(start, start + total):
                urls.append(urljoin(base_url, substitute(media, i, 0)))

    return urls


def _mpd_base_url(mpd_url: str, root) -> str:
    bu = root.find('BaseURL')
    if bu is not None:
        cand = bu.text.strip()
        if cand.startswith('http'):
            return cand
        return urljoin(mpd_url, cand)
    return mpd_url


def _iso_duration(s: str) -> float:
    m = re.match(r'PT(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?', s)
    if not m:
        return 0
    return float(m.group(1) or 0) * 3600 + float(m.group(2) or 0) * 60 + float(m.group(3) or 0)
