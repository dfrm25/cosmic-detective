# Cosmic Detective

Cosmic Detective is a free, kid-friendly way to practice citizen science. Kids, parents, and homeschoolers look at **real, recently captured telescope cutouts** and play a game of *Spot the Difference*: blink between the old picture and the new one, then decide whether the change looks like a real space event or a camera glitch.

It costs **$0/month** to run. There are no accounts, ads, paid APIs, or servers.

## How it works

1. The [Vera C. Rubin Observatory](https://rubinobservatory.org/) photographs the southern sky for its Legacy Survey of Space and Time (LSST) and publishes public alerts when something changes.
2. The [ALeRCE](https://alerce.online/) alert broker classifies those alerts with a free, keyless public API.
3. Every 6 hours, a GitHub Action runs `fetch_space.py`. It picks about a dozen recent, high-confidence candidates (mostly supernova candidates, plus a couple of moving-rock and twinkling-star candidates when they are available), downloads the NEW / OLD / WHAT CHANGED cutouts, gently contrast-stretches them so the pictures are readable on a phone, and saves them in this repository.
4. GitHub Pages serves the static site from the `main` branch. Progress, votes, and nicknames stay in the browser (`localStorage`).

These alerts are **automated candidates**, not officially confirmed or named discoveries. Every card links to the object's page on the ALeRCE LSST Explorer so a parent or teacher can inspect the real data.

## Website

Every push to `main` republishes the site. The 6-hour telescope scan does the same after it saves new pictures.

The GitHub Pages address is [https://dfrm25.github.io/cosmic-detective/](https://dfrm25.github.io/cosmic-detective/). GitHub only lets a person turn Pages on the first time: **Settings → Pages → Source → GitHub Actions**. After that, deploys need no more buttons.

All paths in the site are relative (`./discoveries.json`, `./assets/...`), so the site works on that project subpath.

## Run the first telescope scan

The repository already includes a scan if `discoveries.json` is present. To refresh it yourself:

1. Open the **Actions** tab.
2. If GitHub asks, allow workflows to run.
3. Open **Update discoveries**.
4. Click **Run workflow**.

The scan usually finishes in about a minute and commits new pictures only when something changed. If ALeRCE is unreachable, the action keeps the last good `discoveries.json` and `data/latest-alerts.json` instead of wiping the site.

Optional: to let the scan check the Transient Name Server automatically, add repository secrets **Settings → Secrets and variables → Actions**:

- `TNS_API_KEY`
- `TNS_BOT_NAME`
- `TNS_BOT_ID`

These come from a free TNS bot account. If they are missing, the scan still succeeds and each card gets a manual TNS search link.

Also check **Settings → Actions → General → Workflow permissions** and allow **Read and write permissions**, so the scheduled job can commit the updated pictures.

## Data credit

- Images and alert metadata: NSF-DOE Vera C. Rubin Observatory / LSST public alert stream.
- Classifications, cutouts, and the object explorer: ALeRCE broker, `https://api-lsst.alerce.online` and [https://lsst.alerce.online/](https://lsst.alerce.online/).

Cosmic Detective is an independent free project and is not affiliated with Rubin Observatory or ALeRCE.

## Local preview

```bash
python3 -m http.server 8000
```

Then open `http://localhost:8000/`. To refresh the data locally (needs outbound internet, no API key):

```bash
pip install -r requirements.txt
python3 fetch_space.py
```
