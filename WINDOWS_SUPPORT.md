# Windows support — notes for future-me

Status: **not implemented** (Linux + macOS only). This captures what it would take,
written down while it was fresh. Nothing here is wired up.

The short version: **the extension needs zero changes** — everything OS-specific
lives in the `native-host/` install + registration layer, plus two small tweaks in
`host.js`. Effort is roughly a day of code; the real blocker is *testing* on a
Windows machine.

---

## Auto-detecting the OS inside the extension

Chrome/Chromium hands the OS to any extension, no permission required:

```js
const { os } = await chrome.runtime.getPlatformInfo();
// os ∈ 'win' | 'mac' | 'linux' | 'cros' | 'android' | 'openbsd' | 'fuchsia'
```

- Available in the service worker, popup, and options page.
- Promise-based in MV3 (also accepts a callback).
- No manifest permission needed.

So the **Setup tab can be dynamic.** Today `options/options.js` → `initSetup()`
hardcodes the install command:

```js
$('install-cmd').textContent = `./install.sh ${id}`;
```

Make it OS-aware, e.g.:

```js
const { os } = await chrome.runtime.getPlatformInfo();
$('install-cmd').textContent = os === 'win'
  ? `powershell -ExecutionPolicy Bypass -File install.ps1 ${id}`
  : `./install.sh ${id}`;
```

…and swap the "Node.js 18+ on **Linux or macOS**" line (options.html) for a
Windows variant when `os === 'win'`.

(Alternatives: `navigator.userAgentData.platform` or
`getHighEntropyValues(['platform'])`. `getPlatformInfo()` is purpose-built and the
most reliable — prefer it.)

---

## What already works cross-platform (no changes)

- The entire extension: `manifest.json`, `background/native.js`, popup, options,
  content scripts. Chrome native messaging is fully supported on Windows.
- `host.js` **core pipeline** logic — `yt-dlp → ffmpeg → Whisper` over
  `fetch`/`FormData`/`Blob` (all present in Node 18+ on Windows), plus
  `os.tmpdir()` and `path.join`, which are already portable.

---

## The blockers (all in native-host install / registration)

### 1. The installer is bash and hard-exits on Windows
`native-host/install.sh` branches on `uname -s` (Linux/Darwin) and, for anything
else, prints a "register manually" message and quits. Windows needs a parallel
**`install.ps1`** (PowerShell) or `.bat`.

### 2. Windows registers native hosts via the Registry, not a config directory
The biggest conceptual difference. Linux/macOS drop a manifest JSON into a
`NativeMessagingHosts/` folder. Windows has no such folder — Chrome reads a
registry key whose value points at the manifest (which can live anywhere):

```
HKCU\Software\Google\Chrome\NativeMessagingHosts\com.dramadrill.tutor
  (default) = C:\full\path\to\com.dramadrill.tutor.json
```

- Edge: `HKCU\Software\Microsoft\Edge\NativeMessagingHosts\...`
- Brave: typically reads the Chrome key.

The Windows installer's job = write the manifest file **and** create these keys.

### 3. The host can't be launched as a `.js` — needs a `.bat` wrapper
Linux/macOS generate `host.sh` (`exec node host.js`) and the manifest `"path"`
points at it. Windows can't execute `.js`/`.sh`, so generate a **`host.bat`**
(`node "%~dp0host.js" %*`) and point the manifest `"path"` at that.

> Gotcha: Chrome-on-Windows launching a `.bat` native host has historically been
> finicky with binary stdio. It works, but some projects ship a tiny compiled
> `.exe` shim to be safe. Node's own stdin/stdout binary handling is fine.

### 4. Tool detection in `host.js` assumes Unix names
Two spots to harden:
- `resolveYtDlp()` tries `yt-dlp` then **`python3 -m yt_dlp`**. Windows usually
  has no `python3` — it's `python` or the `py` launcher. Add those fallbacks.
- `spawn`/`spawnSync` of `.cmd`/`.bat` shims on Windows can need `shell: true` or
  explicit `.exe` resolution. Raw `.exe` binaries (`yt-dlp.exe`, `ffmpeg.exe`) are
  fine; pip/npm `.cmd` shims are the risky ones.

### 5. UI copy
`options/options.html` says "Node.js 18+ on **Linux or macOS**" and the Setup tab
shows `./install.sh <id>`. Branch both per-OS (see auto-detect section above).

---

## Effort & the real blocker

- **Code:** moderate, self-contained, ~a day. Write `install.ps1` + `host.bat`,
  add `python`/`py` fallbacks + Windows spawn handling in `host.js`, branch the
  Setup copy/command.
- **No architectural change.**
- **Real blocker = testing.** Windows native-messaging registry + batch-wrapper
  stdio genuinely needs a Windows box to verify.
- **User friction is worse on Windows:** end users are far less likely to have
  `ffmpeg`/`yt-dlp` on PATH. Point them at `winget` / `scoop` / `choco`, or bundle
  the binaries.

## Recommendation if Windows is ever pursued

Consider replacing `install.sh` with a **single cross-platform Python installer**
(`install.py` using `winreg` on Windows and the config-dir approach elsewhere) — one
script for all three OSes instead of maintaining bash + PowerShell separately. The
old `langcap-server/native-host/install.py` already sketched the Windows registry
path and is a decent starting point.
