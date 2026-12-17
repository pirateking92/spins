# Spins

Personal Spotify listening analytics that run entirely in the browser. Spins is a static site with no build step and no server, and it can be installed to an iPhone home screen.

- **Overview:** total hours, plays, new artists, music per month, and a weekday × hour heatmap.
- **Top:** artists, tracks, albums and podcasts as horizontal bar charts, ranked by listening time or by plays. Tap an artist to see their history.
- **Compare:** two years side by side, with month-by-month columns, top 10 lists showing rank changes, and the artists you played more or less.
- **Genres:** top genres and how your genre mix changed over time. The genres come from Spotify's artist tags.
- **Data:** import your Spotify export (the `.zip` itself or the JSON files inside it), and/or connect Last.fm. Your data stays in IndexedDB in your browser.
- **Live:** Now playing, your latest plays added each time the app opens, and an hourly background collector in a private repo.

## Get your data
Go to spotify.com/account/privacy, open **Download your data**, and request **Extended streaming history**. When Spotify emails you, import the zip in the **Data** tab. The older "Account data" `StreamingHistory_music_*.json` files also work, but they only cover the last year.

## Live updates from Spotify
- **Spotify connection:** sign in once (see below). Spins then shows **Now playing** and, each time it opens, adds your last 50 plays from Spotify.
- **Background collector:** Spotify only remembers your last 50 plays, so a private companion repository (`spins-data`) runs a GitHub Action every hour that saves them. Spins reads it with a read-only, fine-grained GitHub token. Setup steps are in the Data tab and in that repository's README.

How the sources combine: your Spotify export is used for the dates it covers, because it has exact play lengths and skips. Live plays fill in everything after it. Gaps of 14+ days are flagged.

## Last.fm (optional, needs a Last.fm Pro API key)
Since December 2026, Last.fm API keys require Pro. If you have one, enter your username and key under Data → Last.fm. Scrobbles then fill in any periods that Spotify data doesn't cover, and genres come from Last.fm tags.

## Spotify connection
1. Create an app at https://developer.spotify.com/dashboard and choose Web API. The app owner needs Spotify Premium.
2. Add the site's URL (for example `https://<you>.github.io/spins/`) as a Redirect URI.
3. Under User Management, add your Spotify account's email address.
4. Paste the Client ID into Spins under **Data**.

Sign-in uses Authorization Code with PKCE, so no client secret is needed. Spotify's API has changed a lot for apps in Development Mode. If it stops returning genre tags, the genre view says so and everything else keeps working.

## Run locally
```
python3 -m http.server 8000   # then open http://127.0.0.1:8000
```

## Host on GitHub Pages
Push to GitHub. Then go to Settings → Pages, choose **Deploy from a branch**, and select `main` / root.
