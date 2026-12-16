# Trip Planner

A zero-build static web app for collaborative trip planning and multi-currency 
expense tracking on OpenStreetMap, with bring-your-own **Firebase Firestore** 
sync.

## Features

- **Map & Places:** Full-viewport OpenStreetMap vector map (MapLibre GL + OpenFreeMap with English labels and OSM raster fallback), color-coded icon + stop-number pins, pin dropping (`📍 Pin` or right-click), OpenStreetMap search (Photon/Nominatim), and Google Maps URL or `lat, lng` import.
- **Flexible Groups:** Group places by day, neighborhood, or theme; drag cards to reorder; open any group as a multi-stop Google Maps route (`↗ Maps`); highlight date-named groups and pins automatically when matching today; rate spots `0–5★`.
- **Multi-Currency Expenses:** Track direct IOUs (*who owes whom*) optionally linked to a place, color-coded for the active user, with per-currency net balances (no hidden currency conversion) and one-click pairwise **Settle**.
- **Desktop & Mobile Layout:** Collapsible, drag-to-resize sidebar on desktop and slide-up bottom sheet on mobile, with collapsible filter bars and a top-right menu (`☰`) for panel switching (`Plan` / `Expenses`), user name, database connection, and backup/import.
- **Local & Live Sync:** Starts with a clean blank map in `localStorage`. Connect a Firebase Firestore database for real-time sync and share a one-click `#connect=...` invite link, or export/import Trip JSON and GeoJSON.
- **Bring-Your-Own AI (Optional):** Connect your own **Gemini**, **Claude**, or **OpenAI-compatible** (e.g. OpenRouter for ChatGPT) API key (`☰` → `✨ AI`, stored strictly in `localStorage` on this device only) to plan Inbox places into groups, suggest visiting orders & times (`✨ Order`), or scout nearby activities as candidate pins (`✨ Nearby` / `✨ Explore`), with optional Google Maps & Web Search grounding.

## Structure

```text
index.html          App layout and modals (MapLibre GL loaded via CDN)
styles.css          Responsive desktop sidebar & mobile bottom-sheet styles
src/
  app.js            UI controller, MapLibre map, gestures, and event wiring
  ai.js             Optional BYO-LLM client (Gemini, Claude, OpenAI-compatible + grounding)
  storage.js        LocalStorage & Firebase Firestore adapters, invite links, JSON/GeoJSON I/O
  gmaps.js          Google Maps URL parser/links and Photon/Nominatim search
  expenses.js       Multi-currency formatting, default currency, and pairwise netting
  dates.js          Date parsing for today highlighting and expense place-picker ordering
  sampleData.js     Categories, group color palette, and blank trip factory
```

## Run Locally

Serve the directory over HTTP (required for ES modules):

```bash
python3 -m http.server 8765
```

Open `http://localhost:8765`.

## Deploy on GitHub Pages

No build step is needed—all assets use relative paths (`./styles.css`, `./src/app.js`).

1. Push this directory to a GitHub repository.
2. In the repo go to **Settings → Pages**.
3. Under **Build and deployment**, select **Deploy from a branch**, pick `main` and `/ (root)`, and click **Save**.
4. Your app will be live at `https://<username>.github.io/<repo>/`.

## Share via Firebase Firestore

1. Create a project at [console.firebase.google.com](https://console.firebase.google.com/) (the free Spark plan is enough).
2. Go to **Build → Firestore Database → Create database** (Production mode).
3. In **Firestore → Rules**, publish:

```js
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /trips/{tripId} {
      allow get, create, update: if true;
      allow list, delete: if false;
    }
  }
}
```

   This allows reading/updating a trip only when someone knows its exact `tripId` (preventing listing or deleting other trips).
4. In **Project Settings → Your apps**, register a **Web App (`</>`)** and copy `firebaseConfig`.
5. In Trip Map, open `☰` → **Connect**, pick a **Trip Name** (click `🎲` to add an unguessable suffix), paste `firebaseConfig`, and click **Connect**.
6. Click the trip name in `☰` → **Share Link** and send the link to friends.
