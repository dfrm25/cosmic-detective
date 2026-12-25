# Cosmic Detective — TNS Hunter

Cosmic Detective is a free static page that lists recent supernova-candidate alerts and cross-matches them against the public Transient Name Server catalog. It is meant for people who want to inspect the cutouts and, if a candidate still looks real and unclaimed, prepare an AT report at [wis-tns.org](https://www.wis-tns.org/).

It costs **$0/month** to run. There are no accounts, ads, paid APIs, or servers. Review status stays in the browser (`localStorage`).

## How it works

1. The [Vera C. Rubin Observatory](https://rubinobservatory.org/) and [ZTF](https://www.ztf.caltech.edu/) publish public alerts when the sky changes.
2. The [ALeRCE](https://alerce.online/) broker classifies those alerts. This project uses the free public APIs, with no key.
3. Every 6 hours, a GitHub Action runs `fetch_space.py`. It keeps high-confidence supernova candidates first detected in the last 14 days and still seen in the last 3 days, downloads the NEW / OLD / DIFFERENCE cutouts, and saves contrast-stretched PNGs in this repository.
4. The same scan downloads the public TNS staged catalog (`tns_public_objects.csv.zip`) plus hourly delta files, using the guest user-agent TNS requires. No TNS API key is needed. Each candidate is matched within 10 arcseconds.
5. If the catalog cannot be downloaded, the scan still publishes the alerts and marks them `check_manually` instead of guessing a match.
6. GitHub Pages serves the static site from `main`.

A missing TNS match is **not** an official discovery. The page never submits a report. Use **Verify on TNS** and the copied AT report packet, then submit yourself under Reports → AT Report.

## Website

Every push to `main` republishes the site. The 6-hour scan does the same after it saves new pictures.

The GitHub Pages address is [https://dfrm25.github.io/cosmic-detective/](https://dfrm25.github.io/cosmic-detective/).

All paths are relative (`./discoveries.json`, `./assets/...`).

## Run a scan locally

```bash
pip install -r requirements.txt
python3 fetch_space.py
python3 -m http.server 8000
```

If the brokers are unreachable, the script keeps the last good `discoveries.json`.

## Data credit

- Rubin / LSST and ZTF alert metadata, classifications, and cutouts: ALeRCE.
- Public object catalog: Transient Name Server, Weizmann Institute of Science.

Cosmic Detective is an independent free project and is not affiliated with Rubin Observatory, ZTF, ALeRCE, or the TNS.
