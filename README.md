# Cosmic Detective

Cosmic Detective is a free, kid-friendly way to practice citizen science. Kids, parents, and homeschoolers look at **real, recently captured telescope cutouts** and play a game of *Spot the Difference*: blink between the old picture and the new one, then decide whether the change looks like a real space event or a camera glitch.

It costs **$0/month** to run. There are no accounts, ads, paid APIs, or servers.

## How it works

1. The [Vera C. Rubin Observatory](https://rubinobservatory.org/) photographs the southern sky for its Legacy Survey of Space and Time (LSST) and publishes public alerts when something changes.
2. The [ALeRCE](https://alerce.online/) alert broker classifies those alerts with a free, keyless public API.
3. Every 6 hours, a GitHub Action runs `fetch_space.py`. It picks about a dozen recent, high-confidence candidates (mostly supernova candidates, plus a couple of moving-rock and twinkling-star candidates when they are available), downloads the NEW / OLD / WHAT CHANGED cutouts, gently contrast-stretches them so the pictures are readable on a phone, and saves them in this repository.
4. GitHub Pages serves the static site from the `main` branch. Progress, votes, and nicknames stay in the browser (`localStorage`).

These alerts are **automated candidates**, not officially confirmed or named discoveries. Every card links to the object's page on the ALeRCE LSST Explorer so a parent or teacher can inspect the real data.

## Turn on the website

1. On GitHub, open this repository and go to **Settings → Pages**.
2. Under **Build and deployment**, set **Source** to **Deploy from a branch**.
3. Choose branch **main** and folder **/ (root)**, then save.
4. After a minute or two the site is at [https://dfrm25.github.io/cosmic-detective/](https://dfrm25.github.io/cosmic-detective/).

All paths in the site are relative (`./discoveries.json`, `./assets/...`), so the site works on that project subpath.

## Run the first telescope scan

The repository already includes a scan if `discoveries.json` is present. To refresh it yourself:

1. Open the **Actions** tab.
2. If GitHub asks, allow workflows to run.
3. Open **Update discoveries**.
4. Click **Run workflow**.

The scan usually finishes in about a minute and commits new pictures only when something changed. If ALeRCE is unreachable, the action keeps the last good `discoveries.json` instead of wiping the site.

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
