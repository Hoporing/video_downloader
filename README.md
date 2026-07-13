![Banner](assets/Yunsu_Hwang_Banner.png)

# video_downloader

HLS / DASH / yt-dlp를 지원하는 Chrome Extension + Python Local Server 구조의 Video Downloader.  
Browser에서 재생 중인 영상을 원하는 해상도로 MP4로 저장할 수 있습니다.

---

## Demo

![Demo 1](assets/demo_1.gif)

![Demo 2](assets/demo_2.gif)

---

## Features

- **자동 URL 분석** — 현재 Tab의 URL과 Cookie를 자동으로 감지하여 HLS/DASH Manifest 또는 yt-dlp로 분석
- **해상도 선택** — 분석된 Format 목록에서 해상도를 선택한 뒤 MP4로 Download
- **HLS (m3u8) 지원** — Segment 병렬 Download (asyncio + Semaphore) + AES-128 복호화
- **DASH (mpd) 지원** — SegmentTemplate / SegmentList Parsing, Video+Audio 분리 후 Mux
- **yt-dlp 통합** — YouTube 등 주요 Platform 지원, 실시간 Progress Bar 표시
- **Cookie / Referer 전달** — Browser Login Session을 그대로 활용하여 인증이 필요한 영상도 Download

---

## Hierarchy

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

## Tech Stack

| 분류 | 내용 |
|------|------|
| Client | Chrome Extension (Manifest V3) |
| Server | Python, Flask |
| Download | aiohttp, yt-dlp |
| 복호화 | PyCryptodome (AES-128) |

---

## Getting Started

**Server:**
```bash
cd server
pip install -r requirements.txt
python app.py
```

**Chrome Extension:**
1. Chrome → `chrome://extensions/` → 개발자 모드 ON
2. "압축해제된 확장 프로그램을 로드합니다" → `client/` Folder 선택

---

## License

본 Project Source Code는 [MIT License](LICENSE)를 따릅니다.

사용된 Open Source Library:

| Library      | License              |
| ------------ | -------------------- |
| yt-dlp       | Unlicense            |
| aiohttp      | Apache 2.0           |
| PyCryptodome | Public Domain / LGPL |
| Flask        | BSD-3                |
