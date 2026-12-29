# FloeAI Mail Tracker

Free open tracking for every email you send from Hostinger Mail (mail.hostinger.com).
No monthly limit, no subscription. It runs on your own free Cloudflare account.

**What's inside**
- `server/` – your tracking server (runs free on Cloudflare)
- `extension/` – the Chrome extension

---

## Part 1 – Put the server online (one time, about 10 minutes)

You need:
- Node.js (already on your laptop)
- A free Cloudflare account – sign up at cloudflare.com and verify your email (no card needed)

Steps:

1. Open a terminal in the `server` folder.
2. Run:
   ```
   npm install
   ```
   (Wrangler may print a notice about a new `cf` tool – you can ignore it.)
3. Log in to Cloudflare (a browser opens – click **Allow**):
   ```
   npx wrangler login
   ```
4. Put the server online:
   ```
   npx wrangler deploy
   ```
   - It creates the database by itself.
   - If it asks you to pick a `workers.dev` name, type any short name (for example `floeai`).
   - At the end it shows your server address, like
     `https://floeai-mail-tracker.yourname.workers.dev` – copy it.
5. Set your password (API key):
   ```
   npx wrangler secret put API_KEY
   ```
   - When it asks, paste a long random password (30+ characters).
   - Save it somewhere safe. You need it in Part 2.
6. Check it: open your server address in the browser.
   You should see: `FloeAI Mail Tracker server is running.`

---

## Part 2 – Install the extension (2 minutes)

1. In Chrome, open `chrome://extensions`
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick the `extension` folder.
4. The Settings page opens:
   - paste your server address
   - paste your password
   - click **Test connection** – it should say "Connected ✓"
   - click **Save**
5. Pin it: click the puzzle icon in Chrome, then the pin next to "FloeAI Mail Tracker".

Keep the `extension` folder where it is – Chrome loads it from there.

---

## Part 3 – Test it once

1. **Turn off Mailcheck** (or any other tracker) in `chrome://extensions`, so emails don't get two trackers.
2. Reload your Hostinger Mail tab.
3. Send a test email to your personal Gmail.
   You should see **"Tracking added ✓"** at the bottom right.
4. **Wait 2 minutes.** Opens in the first 60 seconds after sending don't count (see "Good to know").
5. Open the email in the Gmail app on your phone.
   Within about a minute it shows as opened (dashboard → **Refresh**).
6. Optional deeper check: in Gmail on your computer, open the email → ⋮ menu → **Show original** →
   press Ctrl+F and search `flt-px-`. If you find it, the pixel went out with the email.

If you see **"Sent without tracking"** instead: the email was still sent, but Hostinger's editor didn't keep the pixel.
For now, use **Track an email manually** in the extension popup (it copies the pixel – paste it at the end of your email, then send).

---

## Daily use

- Just send emails as normal. Every email gets tracked.
- **Alt + click Send** = send that one email without tracking.
- Click the extension icon = quick stats and your latest emails.
- **Open dashboard** = all emails, 🔥 Hot (3+ opens in 24 hours), search, Export CSV.
- You get a desktop notification when someone opens an email (you can turn this off in Settings).

---

## Good to know

- Opens in the first 60 seconds after sending are not counted. Spam scanners open emails that fast, people don't.
- Your own views never count (the extension blocks the pixel in your own Chrome).
- Apple Mail can load images by itself. So an open from "Apple Mail (privacy proxy)" may not mean a person read it.
- Gmail and Apple load images through their own servers, so no city is shown for those opens.
- Scheduled emails ("Schedule send") are not tracked.
- It only works in the Chrome where the extension is installed, on mail.hostinger.com.
- If a send fails and the email stays open, it is hidden from the list after a minute.
  If it was actually sent, it comes back by itself on its first open.
- Free limits: Cloudflare's free plan gives 100,000 requests a day. You will use a tiny part of that.
- The pixel is hosted on `workers.dev`. If you notice more emails landing in spam, the fix is a custom domain (see below).
- UK and EU regulators treat email tracking pixels like cookies (PECR / ePrivacy rules), which usually means consent.
  Worth knowing, since you email UK agencies.

---

## Turn it off or remove it

- Pause tracking: click the extension icon and switch it off.
- Delete one email: dashboard → click the row → **Delete this email**.
- Remove everything: delete the extension in `chrome://extensions`, then in the Cloudflare dashboard delete the
  `floeai-mail-tracker` Worker and the `floeai-mail-tracker` D1 database.

---

## If something goes wrong

- **"Wrong or missing API key"** – the password in Settings must be exactly the one from Part 1, step 5.
- **"Can't reach your tracking server"** – check the server address. It must start with `https://`.
- **No "Tracking added" message** – reload the Hostinger tab after installing or changing settings.
- **"The API_KEY secret is not set"** – run Part 1, step 5 again.

---

## Optional, later: your own domain (for example `track.floeai.dev`)

This needs floeai.dev's DNS to be managed by Cloudflare. Moving DNS can break your website and email if done wrong,
so don't change anything there without double-checking every record first.
