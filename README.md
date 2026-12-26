# ⚡ BoltDM — Zero-Merge Adaptive Download Manager

A fast, zero-cost, zero-dependency Internet Download Manager alternative built on Node.js native async I/O (`libuv` + direct positioned writes).

## Why It Beats IDM

| Feature | IDM | BoltDM |
| :--- | :--- | :--- |
| **Final Assembly** | Writes separate temp parts & slowly merges at 100% | **Zero-merge**: pre-allocates once & writes directly to exact file offsets (0ms at 100%) |
| **Work Stealing** | Tears down / opens new TLS connections | **Warm Keep-Alive chunk stealing** over persistent sockets |
| **Concurrency** | Fixed static connection count (causes CDN 429s) | **Adaptive scaling**: ramps up only while speed grows, auto-backs off on rate limits |
| **Disk Wear** | High IOPS + 2x disk writes (temp + merge) | **512 KB RAM write-coalescing** + single write pass |
| **Expired Links** | Clunky manual dialog | **One-click Refresh URL** preserving 100% of downloaded bytes |
| **Extras** | Windows-only, paid ($25) | **Free, MIT, Cross-platform**, Multi-mirror, SHA-256/MD5 auto-verify, 1-click Eco throttle |

## Quick Start

### 1. Run the Web Dashboard & Daemon
Double-click `start-boltdm.bat` or run:
```bash
npm start
```
Open **http://127.0.0.1:6809** in your browser.

### 2. Install the Chrome / Edge / Brave Extension (Zero Cost)
1. Open `chrome://extensions` (or `edge://extensions`).
2. Enable **Developer mode** (top right).
3. Click **Load unpacked** and select the `extension/` folder.
4. Done! Downloads >= 1 MB auto-route to BoltDM with your session cookies & referer headers (and fall back cleanly to the browser if BoltDM isn't running).

### 3. CLI Mode (Headless)
```bash
node src/cli.js https://example.com/large-file.iso -c 16 --sha256 <expected-hash>
```

### 4. Run Tests & Benchmark
```bash
npm test
```
