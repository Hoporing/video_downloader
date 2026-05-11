# video_downloader

HLS / DASH / yt-dlp를 지원하는 Chrome Extension + Python Server 구조의 Video Downloader.  
Browser에서 재생 중인 영상을 원하는 화질로 Download할 수 있습니다.

---

## 실행 화면

![Demo](docs/demo.gif)
<!-- Demo GIF 또는 Screenshot 추가 후 위 경로 업데이트 -->

---

## 구조

```
video_downloader/
├── client/          # Chrome Extension (Browser Side)
│   ├── manifest.json
│   ├── background.js
│   ├── content.js
│   └── popup.js / popup.html
└── server/          # Python Flask Server (Local)
    ├── app.py
    ├── downloader.py
    └── requirements.txt
```

---

## 주요 기능

- **Path A — HLS (m3u8)**: 비동기 Segment 병렬 Download (asyncio, Semaphore 8) + AES-128 복호화 + FFmpeg Concat
- **Path B — DASH (mpd)**: SegmentTemplate / SegmentList Parsing, Video+Audio 분리 Download 후 FFmpeg Mux
- **Path C — yt-dlp**: 일반 영상 사이트 지원, 화질 선택, Download Progress 표시
- **Cookie 전달** — Browser Cookie를 Netscape Format으로 변환하여 인증 페이지 Download 지원
- **Referer 지원** — Referer Header 자동 설정

---

## 기술 스택

| 분류 | 내용 |
|------|------|
| Client | Chrome Extension (Manifest V3) |
| Server | Python, Flask |
| Download | aiohttp, yt-dlp |
| 복호화 | PyCryptodome (AES-128) |
| 변환 | FFmpeg |

---

## 설치 및 실행

**Server:**
```bash
cd server
pip install -r requirements.txt
python app.py
```

**Chrome Extension:**
1. Chrome → `chrome://extensions/` → 개발자 모드 ON
2. "압축해제된 확장 프로그램을 로드합니다" → `client/` 폴더 선택

> FFmpeg가 PATH에 등록되어 있어야 합니다.

---

## License

본 프로젝트 소스코드는 [MIT License](LICENSE)를 따릅니다.

사용된 오픈소스 라이브러리:

| Library | License |
|---------|---------|
| yt-dlp | Unlicense |
| aiohttp | Apache 2.0 |
| PyCryptodome | Public Domain / LGPL |
