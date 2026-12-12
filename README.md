# Chuchee AR Play — GitHub Pages version

Static site, no server. Publish the whole folder to GitHub Pages.

- Save state lives in the phone's localStorage.
- Live Clinton, NC weather via Open-Meteo (free, keyless).
- Eastern Time day/night, seasons, noon–2pm nap.
- AR mode: camera background, screen-anchored (honest copy in-app);
  room context is manual buttons (no server room recognition in static hosting);
  follow mode uses DeviceMotion steps where permitted.
- Updates: bump `VERSION` in index.html AND `version` in version.json together;
  the app checks version.json on open (cache-busted) and reloads if newer,
  preserving the localStorage save.
- Add to Home Screen for the web-app icon (icons/ from nick's 3D Chuchee picture).
