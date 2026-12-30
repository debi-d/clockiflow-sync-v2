## Deploy on Cloudflare (free)

1. Push this folder to your GitHub repo.
2. Cloudflare dashboard > Workers & Pages > Create > import the repo. Project name: `clockiflow-sync-v2`. Leave the build command empty; deploy command `npx wrangler deploy`.
3. Worker > Settings > Variables and Secrets > add a **Secret** named `SYNC_KEY`.
4. Open the new address, enter the key, then Import & Merge your JSON backup.

---

# ClockiFlow — Hardened Offline PWA + Netlify Cloud Sync (v2.3)

ClockiFlow runs 100% offline on both Mac and Windows (via a hardened Service Worker + Web App Manifest) and automatically syncs your focus hours, calendar logs, projects, goals, and quotes to Netlify Blobs whenever you are online.

## Upgrading Your Existing `clockiflow-sync` GitHub Repo (1 Single Deploy = 15 Credits)

1. Unzip `clockiflow-netlify-sync-v2.3.zip` and open the `clockiflow-netlify-sync-v2.3` folder.
2. Open your `clockiflow-sync` repository on GitHub and click **Add file -> Upload files**.
3. Drag all 5 items at once (`public`, `netlify`, `netlify.toml`, `package.json`, `README.md`) into the upload box and click **Commit changes** once so Netlify runs only **1 deploy (15 credits)**.
4. Wait ~15 seconds for Netlify to auto-publish — your `SYNC_KEY` and all saved focus hours in Netlify Blobs stay completely untouched.
5. Refresh your live `.netlify.app` URL **once while online** on your Mac and **once while online** on your Windows PC. Click the green **Synced** pill — once the subtitle shows **`Offline ready`**, you can turn off Wi-Fi and open or refresh ClockiFlow anytime.

## What's Fixed in v2.3

* **Captive-portal Wi-Fi resilience:** Public Wi-Fi HTML login pages or transient 404s no longer permanently disable Cloud Sync on previously synced browsers; edits keep queuing and auto-sync when real internet returns.
* **12-second API timeout on GET & POST `/api/sync`:** Dead/hanging Wi-Fi ("Lie-Fi") cleanly times out into retry backoff instead of hanging on `Syncing...` for minutes.
* **Mid-stream drop protection + Brotli header hygiene (`public/sw.js`):** Navigation fetches buffer the full HTML body inside the 2.5s timeout window and strip stale compression headers, preventing truncated pages or decode errors.
* **Safari/WebKit `event.waitUntil()` compliance:** All background cache writes register synchronously inside the `fetch` listener so Safari never throws `InvalidStateError`.
* **Best-effort optional asset precaching:** Precaching icons and manifest uses `Promise.allSettled()`, so a missing optional icon can never abort offline Service Worker installation.
* **Safari Add-to-Dock PNG icon, live Cache Storage verification, and flicker-free offline startup.**
