# Spins

Personal Spotify listening analytics that run entirely in the browser. Spins is a static site with no build step and no server, and it can be installed to an iPhone home screen.

- **Overview:** total hours, plays, new artists, music per month, and a weekday × hour heatmap.
- **Top:** artists, tracks, albums and podcasts as horizontal bar charts, ranked by listening time or by plays. Tap an artist to see their history.
- **Compare:** two years side by side, with month-by-month columns, top 10 lists showing rank changes, and the artists you played more or less.
- **Genres:** top genres and how your genre mix changed over time. The genres come from Spotify's artist tags.
- **Data:** import your Spotify export (the `.zip` itself or the JSON files inside it). Your data stays in IndexedDB in your browser.

## Get your data
Go to spotify.com/account/privacy, open **Download your data**, and request **Extended streaming history**. When Spotify emails you, import the zip in the **Data** tab. The older "Account data" `StreamingHistory_music_*.json` files also work, but they only cover the last year.

## Spotify connection (optional, for genres)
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
