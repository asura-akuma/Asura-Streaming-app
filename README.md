# Asura Streaming

Stream with a friend to **YouTube Live**: both games side by side, both cameras and both voices, with an image enhancer and an audio mixer. You and your friend can be on **different networks anywhere online**. Each of you opens the app, logs in, adds the other as a friend, and invites them with one click.

| Platform | What it is | Where |
|---|---|---|
| **Website** | Open the server address in Chrome or Edge | `public/` (served by `server.js`) |
| **Windows app** | Installable `.exe` with its own screen picker, game-sound capture, and streaming from your own PC | `desktop/` |
| **Android app** | Installable `.apk`, can stream your **mobile game** (screen + game sound + mic + selfie bubble) | `mobile/android/` |
| **iPhone app** | Xcode project (needs a Mac to build) | `mobile/ios/` |

All of them use the **same accounts, friends and invites**, so a Windows user can invite an Android user and so on.

## ⬇️ Download

Get the latest **Windows installer** and **Android APK** from the [Releases page](https://github.com/asura-akuma/Asura-Streaming-app/releases/latest).

```
             ┌──────────── Online server (server.js) ─────────────┐
             │ accounts · friends · who's online · invites ·       │
             │ connection setup · TURN relay info · YouTube relay  │
             └──────▲──────────────────────────────▲──────────────┘
                    │ login / invite                │
   You (host, Windows app / website)           Friend (any app)
   game + cam + mic ◄──── direct WebRTC video & voice ────► game + cam + mic
        │ split-screen + enhancer + mixer
        └──► FFmpeg ──► YouTube Live
```

## How you use it

1. Both of you open the app and **Create account**.
2. On **Friends**, type your friend's username and press **Add friend**. They press **Accept**.
3. When your friend shows **Online**, press **Invite**. Their app rings, and they press **Join**.
4. Each of you shares your **game screen**, **camera** and **mic**.
5. Optional: press **📱 Add my phone camera**, and the phone (logged in to the same account) asks **Use as camera?**
6. Choose a layout and enhancer, press **▶ Sign in with YouTube** (once), and press **Go live**. The app creates the live stream on *your own* channel automatically. You can still tick **Use a stream key instead** and paste a key from YouTube Studio.

### Up to 10 people – you choose what goes live
One studio holds **you + 9 friends** (each can also add their own phone as a camera). In **1 · Who's in** every person has four switches:

| Switch | What it does |
|---|---|
| 🖥 Screen | their game screen is in the picture (up to 4 at once: 1 full, 2 side by side or top/bottom, 3–4 in a grid; **Spotlight** shows ★ big and the rest small) |
| 🙂 Face | their camera shows – on their own screen, or in a row along the bottom |
| 🎙 Voice | their mic is heard on the stream |
| 🎮 Sound | their game sound is heard on the stream |

Quick scenes: **👥 Everyone**, **🙋 Only my screen**, **🙂 Faces only** (a video-call grid). **Only this screen** on a person shows just their game. Example: *his screen + my face + his face + everyone's voices* = press **Only this screen** on him and turn off the other friends' 🙂 Face.
Friends see on their own screen what of theirs is live. Off-air friends automatically send a small preview instead of full quality, so many people don't overload your internet. The host still receives everyone, so with many friends on screen you need good **download** speed (about 3–6 Mbps per on-air screen).

### How each person streams to their own channel
Everyone logs in with their own Asura account and connects their own YouTube channel with **Sign in with YouTube** (Google's official login: the app never sees your Google password). When you press Go live, the server asks YouTube to create a broadcast on your channel and the app sends the video there. YouTube needs live streaming enabled on the channel once at [youtube.com/features](https://www.youtube.com/features); the first time takes up to 24 hours.

## 1 · Put the server online (required for different networks)

The server must run on the internet. Your PC can't do this, because your friend can't reach it.

### Option A: completely free – Render + Turso + UptimeRobot (about 15 minutes)
No card needed for any of the three.

**Step 1 · Free database (Turso) – keeps accounts and friends forever**
1. Go to **turso.tech** → **Sign up** → *Continue with GitHub*.
2. **Create Database** → name `asura` → pick the location nearest your users → **Create**.
3. On the database page copy the **URL** (looks like `libsql://asura-yourname.turso.io`).
4. Press **Create Token** (expiration: *Never*, access: *Read & Write*) and copy the token. Keep it secret.

**Step 2 · Free server (Render)**
1. Go to **render.com** → **Sign up** → *GitHub* (allow access to the Asura-Streaming-app repository).
2. **New + → Blueprint** → pick **asura-akuma/Asura-Streaming-app** → Render reads `render.yaml`.
3. It asks for values: paste `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` from step 1. Leave the others empty for now.
4. **Apply**. The first build takes 5–10 minutes. Open `https://asura-streaming.onrender.com/healthz`; it shows `ok` when it's running. In the **Logs** you see `Database: Turso (… rows loaded)`.
   If Render gives you a different address (because the name was taken), the apps must be rebuilt with yours.

**Step 3 · Keep it awake (UptimeRobot)**
Render's free plan sleeps after 15 minutes without visitors (the next visit then waits about a minute).
1. Go to **uptimerobot.com** → free sign-up.
2. **Add New Monitor** → type *HTTP(s)* → URL `https://asura-streaming.onrender.com/healthz` → interval **5 minutes** → **Create**.

**What the free plan can and can't do**
| | Free |
|---|---|
| Accounts, friends, invites, the 10-person studio | ✅ (studio video goes directly between users) |
| Go live from the Windows app or Chrome | ✅ |
| Android "Share game screen" in the studio | ✅ (re-packed, not re-encoded – light) |
| Two phones combined by the server ("Stream my phone game" with a friend) | ⚠️ needs real CPU – too slow on free |
| Streaming hours | ⚠️ about 2–3 GB per streaming hour; Render's free monthly bandwidth runs out after roughly 30–40 hours of streaming |
| Restarts | Render restarts free servers sometimes: accounts stay (Turso); an open studio closes and must be reopened |

When it gets busy, change `plan: free` to `plan: starter` ($7/month) or `standard` ($25/month for several streams at once) in Render – nothing else changes.

### Option B: any VPS with Docker
```powershell
docker build -t asura-streaming .
docker run -d -p 80:4000 -v asura-data:/data asura-streaming
```
Put it behind HTTPS (for example Caddy or Cloudflare). Camera and mic only work on `https://` addresses.

### TURN relay (strongly recommended)
Many home and mobile networks block direct connections. Create a free account at **metered.ca** (TURN server, free tier), then set these environment variables on the server:
`METERED_DOMAIN` (for example `yourapp.metered.live`) and `METERED_API_KEY`.
Instead of Metered, you can use your own TURN server with `TURN_URL`, `TURN_USER` and `TURN_PASS`.

### "Sign in with YouTube" setup (once, by the server owner)
1. Go to [console.cloud.google.com](https://console.cloud.google.com), create a project, and enable **YouTube Data API v3**.
2. **OAuth consent screen**: type External, app name *Asura Streaming*, add the scope `.../auth/youtube`, privacy policy URL `https://<your-server>/privacy.html`.
3. **Credentials → Create OAuth client ID → Web application**, redirect URI `https://<your-server>/api/youtube/callback`.
4. Put the client ID and secret in the server environment as `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` (optionally `PUBLIC_URL=https://<your-server>`).

While the Google app is in **Testing** mode, only up to 100 Google accounts you list as test users can sign in. For everyone, press **Publish app** and submit it for Google's verification (they check the privacy page and may ask for a short video of the sign-in). Until then, other users can always use a stream key.

## 2 · Windows app
```powershell
cd desktop
npm install
npm start          # run it
npm run dist       # build the installer: desktop\dist\Asura Streaming Setup 1.0.0.exe
```
On first start it asks for your server address (you can change it later in **App → Change server…**). To build it with your address built in, set `"studioServerUrl"` in `desktop/package.json` before `npm run dist`. Send the `Setup.exe` to your friend.

Advantages over the website: it never pauses while the game is in front, you pick a game window with one click, game sound is captured automatically, and the stream is encoded on your own PC.
The installer isn't code-signed, so Windows SmartScreen shows "Windows protected your PC" → **More info → Run anyway**. A code-signing certificate removes this.

## 3 · Android app
```powershell
cd mobile
npm run set-server -- https://your-server.onrender.com
npx cap sync
npm run android:apk  # → mobile\android\app\build\outputs\apk\debug\app-debug.apk
```
Send the APK to your phone or your friend's phone and install it (allow "install unknown apps"). For the Play Store, open it in Android Studio (`npm run android:open`) and build a signed release bundle.

### Android in the 10-person studio (same buttons as a computer)
In the Android app, **🎮 Share game screen** works like on a computer: allow "Start recording", open your game, and your phone game + game sound appear in the studio as your screen. Your camera and mic go through the normal connection, so the host can switch your 🖥 Screen / 🙂 Face / 🎙 Voice / 🎮 Sound on and off like anyone else's. The phone game travels through the server (it is only re-packed, not re-encoded), so it shows about 1–2 seconds after your voice.

**Hosting from a phone** also works (invite, switches, layouts, enhancer, Go live). The phone that hosts builds the stream, so Android may slow it down while another app is in front: host on a second phone/tablet or a computer, or use **Stream my phone game** (below) when you host and play on the same phone.

| Device | Join + camera/mic | Share game screen | Host the studio |
|---|---|---|---|
| Windows app / Chrome or Edge on a computer | ✅ | ✅ | ✅ |
| Android app | ✅ | ✅ (through the server, ~1–2 s behind) | ✅ (best on a device you don't play on) |
| iPhone / phone browsers | ✅ | ❌ (Apple/browsers don't allow it) | ✅ (best on a device you don't play on) |

### Streaming a mobile game from Android
In the Android app, open the studio and use **🎮 Stream my phone game**:
1. Press **● Go live from my phone**, allow the mic/camera, then allow **screen recording** ("Start now").
2. Open your game. The phone's screen, the game's sound (Android 10+), your mic and a round **selfie-camera bubble** go live. Drag the bubble anywhere; it needs **Display over other apps** (the app offers to open that setting).
3. Stop from the notification, or back in the app.

**Two phones in one stream:** the host invites player 2. Player 2 opens the studio and presses **🎮 Send my phone game**: their phone waits on the server. When the host presses **Go live from my phone**, the server puts both games into one picture (top/bottom or side by side), mixes both sounds and sends it to YouTube. Player 2 needs **no YouTube channel**. If they have one, they can tick **Also go live on my YouTube channel** (after **Sign in with YouTube**), and the same stream goes live on both channels at once. That also works from the website and the Windows app.

Some games block screen recording or sound capture (a black screen or silence). That is the game's choice, and no app can get around it.

## 4 · iPhone app
Needs a **Mac with Xcode** and an Apple ID. Copy the `mobile` folder to the Mac, then run:
```bash
npm install
npm run set-server -- https://your-server.onrender.com
npx cap sync ios
npx cap open ios   # Xcode: choose your Team, then Run on your iPhone
```
To give it to friends, use TestFlight or the App Store (Apple Developer Program, $99/year).

## Run everything on this PC (for testing)
```powershell
npm install
npm start
```
Open `http://localhost:4000` and `http://127.0.0.1:4000` in two tabs. They count as two separate users.

## Good to know
- **iPhone**: the website works in Safari for login, invites, camera and mic, but Apple doesn't let websites capture the screen, so an iPhone can't send its game yet. That needs a ReplayKit broadcast extension built on a Mac (see "iPhone app"). Until then, mirror the iPhone to a PC (AirPlay receiver app) and share that window from the Windows app.
- **Discord voice chat**: if you already talk on Discord, your friend's voice is in your game sound. Mute *Friend's mic* in the mixer so it isn't heard twice.
- Website or phone hosts stream through the online server (video is passed through without re-encoding, so a small server is enough). The Windows app streams straight from your PC.
- Upload speed: 720p30 needs about 5 Mbps of upload, and 1080p60 needs about 10 Mbps.
- Server settings: `PORT` (4000), `DATA_DIR` (accounts database), `METERED_DOMAIN`, `METERED_API_KEY`, `TURN_URL`, `TURN_USER`, `TURN_PASS`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `PUBLIC_URL`, `RELAY_REENCODE=1` (re-encode on the server), `X264_PRESET`, `X264_PRESET_SPLIT` (two-phone split screen, default superfast), `FFMPEG_PATH`, `NO_HTTPS=1`.

## Scaling to many users
- **Video between friends doesn't touch the server.** It goes directly between the two players (or through the TURN relay), so friends, invites and logins are cheap: one small server handles thousands of people online.
- **Two phones in one split screen is the heaviest job**: the server decodes both games and encodes a new picture, about one full CPU core per stream at 720p (use Render's Standard plan or bigger, or set `X264_PRESET_SPLIT=ultrafast`). A single phone stream is just passed through and costs almost nothing.
- **What costs server power is streaming from the website or phone**, because the server forwards that video to YouTube. The Windows app streams from the user's own PC and costs the server nothing. Each website stream uses roughly the upload bitrate (4–9 Mbps) and a little CPU, so a $7 server handles a handful at once; for more, raise the plan or run several copies.
- **TURN relay traffic** grows with users whose networks block direct connections; Metered's paid plans or your own coturn servers handle that.
- **YouTube API quota**: Google gives 10,000 units/day by default; each Go live uses about 150, so about 60 sign-in streams a day. Request a quota increase in Google Cloud when you grow; stream-key streams don't use quota.
- **Database**: SQLite on one server is fine for tens of thousands of accounts. For several servers behind a load balancer, move accounts to Postgres and presence/invites to Redis.
