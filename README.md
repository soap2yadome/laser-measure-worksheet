# Laser Measure Worksheet

A small web app for measuring rooms with a **Bosch GLM 50 C** laser measure over Bluetooth.

1. Build a room worksheet: walls (clockwise, with a direction and a rough estimate), doors/windows, and any other measurements (ceiling heights, diagonals, rough-ins).
2. Tap **Connect GLM**, pick the meter, and the full-screen **measuring mode** opens: the plan shows the wall or opening to shoot, with the GLM position and laser target drawn on it. Press measure on the GLM, then **Accept** or **Re-measure**. Taking the next reading accepts the one on screen and fills the next blank.
3. Export the worksheet as JSON or CSV, or print it blank or filled in.
4. A whole house can live in the app: import a `glm-house/1` file (many rooms grouped by floor), export every room at once, and print every room, one per page.

Works in **Chrome or Edge on Windows** and **Chrome on Android** (Web Bluetooth). iPhone browsers can't use Web Bluetooth; you can still type values in.
Data is kept in your browser (localStorage) and in files you export. Nothing is uploaded.

## Bluetooth details
GLM 50 C, community-documented protocol: service `02a6c0d0-0451-4000-b000-fb3210111989`, characteristic `02a6c0d1-0451-4000-b000-fb3210111989`. The app subscribes to indications and writes `C0 55 02 01 00 1A` to turn on sync mode. Measurement packets start `C0 55 10`; bytes 7-10 are a little-endian float in meters. Raw packets show under "Bluetooth log" at the bottom of the page.

## Worksheet file format
`glm-worksheet/1` JSON: `{name, date, measured_by, items:[{kind: wall|door|window|extra, code, label, dir, est, wall, estOff, estW, from, vals:{field:{in, src, t}}}]}` (inches). Exports also carry a `summary` block keyed by code. A house file is `{format: "glm-house/1", sheets: [worksheet, ...]}`; each worksheet may carry a `floor`.

## Dropbox sync (v10)

Tap **Sync** to keep a phone and a PC on the same rooms. Each device signs in with Dropbox's own page (OAuth with PKCE, no secret, no password in the app) and syncs one file: `Dropbox/Apps/<your app>/house.json` (a normal glm-house/1 file you can also import).

Merging: each room keeps the copy changed most recently for its walls, doors and names; readings merge one by one, newest wins, so readings taken on two devices are both kept. Deleted rooms are remembered so they don't come back. Sync runs a few seconds after each change, when the app opens, and when it comes back online.

One-time setup: create a Dropbox app at dropbox.com/developers/apps (Scoped access, App folder), tick `files.content.read` and `files.content.write` on Permissions, add this site's address as an OAuth 2 Redirect URI on Settings, then paste the App key into the app when it asks. The key stays in that browser only.
