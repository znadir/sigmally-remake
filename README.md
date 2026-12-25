# Dark Cells

A dark-mode, agar.io-style game with multiplayer, chat and bots.

## Run it on your computer

You need [Node.js](https://nodejs.org) 18 or newer.

```sh
npm install
npm start
```

Open <http://localhost:3000>. Open a second tab to see two players in the same world. Friends on the same Wi-Fi can join at `http://YOUR-IP:3000` (run `ipconfig` to find your IPv4 address, and allow Node.js through the firewall if asked).

Opening `index.html` directly still works as an offline game against bots.

## Publish it for free

Neither option needs you to buy a domain. GitHub Pages and other static hosts are **not** enough for multiplayer, because they can't run `server.js`.

### Option A: Render (stays online without your computer)

**1. Put the code on GitHub.** Create a free account at [github.com](https://github.com), then create a new empty repository named `dark-cells`. From this folder, run the following, replacing `YOUR-USERNAME`:

```sh
git init
git add .
git commit -m "Dark Cells"
git branch -M main
git remote add origin https://github.com/YOUR-USERNAME/dark-cells.git
git push -u origin main
```

If you'd rather not use Git, choose **uploading an existing file** on the empty repository page and drag in every file in this folder **except `node_modules`**.

**2. Deploy.** Sign up at [render.com](https://render.com) with your GitHub account, choose **New > Web Service**, select the repository, and use these settings:

| Setting | Value |
| --- | --- |
| Language | Node |
| Build Command | `npm install` |
| Start Command | `npm start` |
| Instance Type | Free |

Pick the region closest to your players, then deploy. When it finishes, share the `https://your-service-name.onrender.com` address.

**3. Update it later** by pushing to GitHub. Render redeploys automatically, which restarts the game.

**Free plan limits** ([details](https://render.com/docs/free), checked December 2026):

- The server sleeps after 15 minutes without traffic. The next visitor waits about a minute while it wakes.
- 5 GB of outbound data per month is included. One player used about 2 kB/s in local testing (roughly 7 MB per hour), and busier games use more. Without a payment method, Render suspends the service until next month if you run out. With one, it bills the extra.
- 750 running hours per month, with a small shared CPU. Expect it to suit a group of friends rather than a crowd.

### Option B: Cloudflare Quick Tunnel (no account, instant)

Your computer runs the game and Cloudflare gives it a temporary public address. Good for an evening with friends.

```sh
winget install --id Cloudflare.cloudflared
```

Start the game with `npm start`, then in a second terminal:

```sh
cloudflared tunnel --url http://localhost:3000
```

Share the `https://....trycloudflare.com` address it prints. The address stops working when you close that terminal or your computer sleeps, and you get a new one each time. Cloudflare offers [Quick Tunnels](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) for testing, with no uptime guarantee.

## Settings

Game rules are at the top of `world.js` (`FOOD_MASS`, `BOT_COUNT`, `START_MASS` and so on). The player limit (`MAX_CONNECTIONS`) is in `server.js`. Restart the server after changing them.
