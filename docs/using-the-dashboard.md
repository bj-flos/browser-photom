# Using the photometry dashboard

A [Voici](https://github.com/voila-dashboards/voici) deployment of the same
real bandaid pipeline as `watch_photometry.ipynb`, for someone who doesn't
want to touch a notebook: fill in a small metadata form, drag a folder of
FITS frames onto a drop zone, watch a progress bar, then click one button to
download a zip of the `.star` starlists. Every `.star` file name and the zip
name carry the bandaid and browser-photom commit SHAs that produced them
(`<stem>.bandaid-<sha>.browser-photom-<sha>.star`), since the starlist schema
cannot record software versions yet; `pixi run build-info` (run by both build
tasks) writes those SHAs to a gitignored `content/build_info.py`.

For the build, the `dash` pixi environment, the provenance stamp and the
GitHub Pages workflow in detail, see
[dashboard.md section 7](dashboard.md#7-build-and-environment). This page is
the short user guide.

## Where it runs

The same build is published automatically to GitHub Pages at
<https://mwcraig.github.io/browser-photom/> on every push to `main`
(`.github/workflows/pages.yml`). There the root page redirects straight to the
dashboard (`pages/index.html` replaces Voici's index); the developer notebook
list is still reachable at
<https://mwcraig.github.io/browser-photom/voici/>. Only the dashboard is
meant to work on the public site — `local_images.ipynb` and the astroquery
notebooks need the `localhost` helper described in
[notebooks.md](notebooks.md).

To run it locally:

```sh
pixi run build-dash   # build content/ into dist-dash/ with voici, in a separate pixi env
pixi run serve-dash   # serve dist-dash/ at http://localhost:8010
```

Then open
<http://localhost:8010/voici/render/photometry_dashboard.html> directly —
Voici's own index page also lists the developer notebooks (`demo.ipynb`,
`watch_photometry.ipynb`, ...), which isn't what a non-Jupyter user should be
looking at.

## Asterism mode (`?asterism=true`)

Opening the dashboard with `?asterism=true` (for example
`https://mwcraig.github.io/browser-photom/?asterism=true`; the landing page
passes the query string on) adds a **Use Asterism** button above the form.
Without a click the page is the ordinary Seestar photometry page. The button
opens the **Asterism** panel in its place; **Close** folds it away again
without signing out or dropping the picked observations. In the panel:

1. **Server**: the Asterism instance, by default the production one at
   `https://scheduler.first-light-systems.com`. Any other instance can be
   typed in; it must be `https://`, except a server on this machine
   (`http://localhost:…`). The last server used is remembered in the browser.
2. **Sign in** with the account's **email and password**, or with an Asterism
   **API key**, pasted as Asterism shows it when the key is made
   (`nska_…:nsk_live_…`; Profile → API Keys). A read-only key is enough.
3. Pick one or more of **your observations**, listed newest first (the ones
   you created; "Show older observations" pages back). **Refresh** re-fetches
   the list (to pick up observations submitted since sign-in) without signing
   out. Two filters narrow what the list shows: a **Created** date range
   (default the last 7 days) and a checkbox per **observatory** (all ticked, so
   all show). The filters only change what is displayed, not what has loaded;
   the selection count notes any picks a filter is currently hiding. The
   picked observations must all come from **one observatory**: a selection that
   spans two sites (or includes an observation with no observatory) is refused
   with an error naming them, since one run uses one site.
4. **Next: check what they contain** asks Asterism how many images and star
   files each picked observation has, and offers two ways on:
   - **Use Asterism's star files**: the `.star` files Asterism already made
     (on the observatory PC, with bandaid; marked provisional) are downloaded
     as one ZIP per observation and become a finished run each, ready to
     download below. No photometry runs in the browser. Offered only when
     every picked observation has star files.
   - **Download the images and make the star files here**: each observation's
     frames are downloaded as Asterism's ZIP, unpacked in the page, and run
     through bandaid exactly like a dropped folder, one observation (one run)
     at a time. The images stay in the page's memory and are never saved to
     your computer; what you download afterwards is the star files. Fpacked frames (`.fits.fz`) are decompressed in the kernel
     first. Offered only when every observation has images and fits within
     the server's ZIP limits (500 files, 20 GiB by default). Keep the tab
     visible, as for any run.

**Observer code and site.** The signed-in user's AAVSO observer code (the
Asterism profile's `aavso_observer_code`) and the picked observatory's
latitude, longitude and elevation are filled into the form below. Any of them
can be changed there: a value you type is kept even if Asterism fills the
form again (another pick, signing in again); empty the field to hand it back
to Asterism. Without an observer code in the profile, type it into the form.

The password, key and session tokens stay in the page: they are sent only to
the chosen server, never stored, and never passed to the Python kernel or
included in tester reports. The kernel gets the server, who signed in, their
observer code, the site, the picked observations
(`DashboardView.asterism_selection`) and the downloaded files.

The Asterism server must allow requests from the dashboard's address: its
`CORS_ORIGIN` setting has to include `https://mwcraig.github.io` (and
`http://localhost:8010` for local builds). Until it does, sign-in fails with
"Could not get an answer from …".

To test a local build against production without changing its `CORS_ORIGIN`,
serve the build with the local test server instead of `serve-dash`:

```
pixi run -e dash build-dash
pixi run node --use-system-ca scripts/asterism_dev_proxy.mjs
```

and open `http://localhost:8020/?asterism=true`. It serves `dist-dash/` and
forwards `/api/v1/*` to production (`--upstream` picks another instance), so
the page and the API share one origin. The panel notices it and fills in
`http://localhost:8020` as the server.

## The form

The form needs an AAVSO **observer code** and the site's **elevation** in
metres; latitude and longitude come from the frame headers (`SITELAT`/
`SITELONG`) and only need to be filled in to override what the headers say.

## Dropping frames

Drop one folder at a time, with its FITS files directly inside it — not
nested in subfolders — or use the keyboard-accessible "…or choose a folder"
button next to the drop zone; a nested export has to be dropped one leaf
folder at a time. `results/` accumulates `.star` files across every folder
dropped in one browser session, so the download button always bundles
everything so far, but it's cleared automatically on the very first drop
after a fresh page load, so a new session never inherits a previous one's
leftovers.

## The run log and "Save log"

The log under the progress bar shows only the last 12 lines, and trims each
bandaid warning to one line of at most 200 characters (and a warning that
repeats on every frame to its first time). **Save log**, under it, downloads
the whole session as a text file, nothing shortened: every line with its
time, every bandaid warning in full with any traceback and every repeat, and
every skipped frame with its complete reason (the panel folds a Gaia
cooldown's skips into one counted line; the file lists each frame). The file
names the build it came from. It is made in the browser and goes only to your
downloads; the last 100,000 lines are kept.

## Keep the tab visible

`watch_photometry.ipynb` remains the developer/debug path — same pipeline,
run from a notebook one frame at a time, with the file-browser watch loop
described in [notebooks.md](notebooks.md) (and its two operational rules). The
dashboard removes the closed-file-browser rule — images never touch the
contents drive — but the visible-tab rule still applies: a hidden tab slows a
dashboard run about 7x too. The dashboard says so at each point it matters: a
dialog before the run starts (with a "Don't show this again" box, remembered
in the browser; a "Show the tab warning again" button appears under the drop
zone to undo it), a notice above the progress bar for the whole run, a
one-time reminder if the pointer leaves the page mid-run, a "⚠ Slowed ~7×"
prefix on the tab title while the tab is hidden, and, on coming back, a
banner saying how long the tab was hidden and how many frames finished
meanwhile — even when the run finished while you were away. To do other
things during a run, drag the dashboard's tab into its own window and keep at
least part of that window uncovered: a window that other windows cover
completely is throttled just like a hidden tab. See `docs/dashboard.md` for
the dashboard's architecture, wire protocol, and known limits, chief among
them: **no resume across a page reload** — refreshing the tab mid-run loses
progress, unlike the watch-loop notebooks' IndexedDB-backed queue.
