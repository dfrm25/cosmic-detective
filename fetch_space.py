#!/usr/bin/env python3
"""Cosmic Detective data engine.

Pulls recent, high-confidence supernova-candidate alerts from the free, keyless
ALeRCE APIs for Vera C. Rubin Observatory (LSST) and, when reachable, ZTF.
Saves contrast-stretched NEW / OLD / DIFFERENCE cutouts in ./assets/stamps/,
cross-matches each candidate against the public TNS staged catalog, and writes
./discoveries.json for the static web app.

If the brokers are unreachable or return nothing usable, the last good
discoveries.json and stamps are left untouched.
"""

from __future__ import annotations

import csv
import gzip
import io
import json
import math
import re
import shutil
import sys
import tempfile
import time
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlencode

import numpy as np
import requests
from PIL import Image

ROOT = Path(__file__).resolve().parent
OUT_JSON = ROOT / "discoveries.json"
OUT_SNAPSHOT = ROOT / "data" / "latest-alerts.json"
STAMP_DIR = ROOT / "assets" / "stamps"
STAMP_URL_PREFIX = "./assets/stamps/"

# Same endpoints the official `alerce` Python client (v2.4.0) uses for survey="lsst".
API = "https://api-lsst.alerce.online"
OBJECTS_URL = f"{API}/object_api/list_objects"
DETECTIONS_URL = f"{API}/lightcurve_api/detections"
CLASSIFIERS_URL = f"{API}/classifier_api/classifiers"
STAMP_URL = f"{API}/stamps_api/stamp"
# LSST objects are served by the LSST explorer. alerce.online is the ZTF explorer
# and does not open these numeric Rubin object IDs.
EXPLORER_URL = "https://lsst.alerce.online/object/{oid}?survey=lsst"
ZTF_OBJECTS_URL = "https://api.alerce.online/ztf/v1/objects/"
ZTF_DETECTIONS_URL = "https://api.alerce.online/ztf/v1/objects/{oid}/detections"
ZTF_STAMP_URL = "https://avro.alerce.online/get_stamp"
ZTF_EXPLORER_URL = "https://alerce.online/object/{oid}"
TNS_SEARCH_PAGE = "https://www.wis-tns.org/search"
TNS_CSV_BASE = "https://www.wis-tns.org/sites/default/files/tns_public_objects/"
TNS_GUEST_UA = 'tns_marker{"tns_id":0,"type":"guest","name":"Cosmic Detective"}'
TNS_RADIUS_ARCSEC = 10
# LSST alert fluxes are in nanojansky. Verified against the ALeRCE LSST explorer.
AB_ZEROPOINT_NJY = 31.4

SURVEY = "lsst"
RUBIN_SURVEY_ID = 1
FALLBACK_CLASSIFIER = "stamp_classifier_rubin_beta_20260421"

SOURCE_BROKER = "ALeRCE (Automatic Learning for the Rapid Classification of Events)"
SOURCE_SURVEY = "Vera C. Rubin Observatory - Legacy Survey of Space and Time (LSST)"

MIN_PROBABILITY = 0.7
MAX_AGE_DAYS = 3.0
MAX_DISCOVERY_AGE_DAYS = 14.0
TARGET_TOTAL = 12
LSST_TARGET = 8
ZTF_TARGET = 4
ZTF_FID = {1: "g", 2: "r", 3: "i"}

STAMP_TYPES = {"new": "cutoutScience", "old": "cutoutTemplate", "diff": "cutoutDifference"}
UPSCALE = 8

HTTP_TIMEOUT = 45
HTTP_RETRIES = 3
POLITE_DELAY_S = 0.25

BAND_NAMES = {"u": "u", "g": "g", "r": "r", "i": "i", "z": "z", "y": "y"}


def log(msg: str) -> None:
    print(f"[fetch_space] {msg}", flush=True)


class UpstreamError(RuntimeError):
    pass


session = requests.Session()
session.headers["User-Agent"] = "CosmicDetective/1.0 (+https://github.com/dfrm25/cosmic-detective)"


def http_get(url: str, params: dict) -> requests.Response:
    last_exc: Exception | None = None
    for attempt in range(1, HTTP_RETRIES + 1):
        try:
            resp = session.get(url, params=params, timeout=HTTP_TIMEOUT)
            if resp.status_code == 200:
                time.sleep(POLITE_DELAY_S)
                return resp
            if resp.status_code in (429, 500, 502, 503, 504):
                last_exc = UpstreamError(f"HTTP {resp.status_code} from {url}")
            else:
                raise UpstreamError(f"HTTP {resp.status_code} from {url}: {resp.text[:200]}")
        except requests.RequestException as exc:
            last_exc = exc
        time.sleep(2 * attempt)
    raise UpstreamError(f"giving up on {url}: {last_exc}")


def pick_classifier() -> tuple[str, str]:
    """Newest Rubin stamp classifier that labels SN/asteroid/VS."""
    try:
        items = http_get(CLASSIFIERS_URL, {}).json()
    except (UpstreamError, ValueError) as exc:
        log(f"classifier list unavailable ({exc}); using {FALLBACK_CLASSIFIER}")
        return FALLBACK_CLASSIFIER, "unknown"
    rubin = [
        c for c in items
        if c.get("survey_id") == RUBIN_SURVEY_ID
        and c.get("classifier_name", "").startswith("stamp_classifier_rubin")
        and "SN" in c.get("classes", [])
    ]
    if not rubin:
        return FALLBACK_CLASSIFIER, "unknown"
    best = max(rubin, key=lambda c: (c["classifier_name"], c.get("classifier_version", "")))
    return best["classifier_name"], best.get("classifier_version", "unknown")


def now_mjd() -> float:
    return datetime.now(timezone.utc).timestamp() / 86400.0 + 40587.0


def discovery_is_fresh(obj: dict, current_mjd: float) -> bool:
    try:
        first = float(obj["firstmjd"])
    except (KeyError, TypeError, ValueError):
        return False
    return current_mjd - first <= MAX_DISCOVERY_AGE_DAYS


def rank_candidates(items: list[dict]) -> list[dict]:
    """Prefer new multi-detection candidates, newest first discovery first."""
    current = now_mjd()
    fresh = [i for i in items if discovery_is_fresh(i, current)]
    return sorted(
        fresh,
        key=lambda i: (
            int(i.get("n_det") or i.get("ndet") or 0) >= 2,
            float(i.get("firstmjd") or 0),
            float(i.get("probability") or 0),
        ),
        reverse=True,
    )


def list_candidates(classifier: str, class_name: str) -> list[dict]:
    params = {
        "survey": SURVEY,
        "classifier": classifier,
        "class_name": class_name,
        "probability": MIN_PROBABILITY,
        "ranking": 1,
        "page_size": 100,
        "order_by": "lastmjd",
        "order_mode": "DESC",
    }
    items = http_get(OBJECTS_URL, params).json().get("items", [])
    if not items:
        return []
    newest = max(i["lastmjd"] for i in items)
    recent = [i for i in items if newest - i["lastmjd"] <= MAX_AGE_DAYS]
    return rank_candidates(recent)


def best_detection(oid: str, class_name: str) -> dict | None:
    dets = http_get(DETECTIONS_URL, {"survey_id": SURVEY, "oid": oid}).json()
    good = []
    for d in dets:
        if not d.get("has_stamp"):
            continue
        if d.get("reliability") is not None and d["reliability"] < 0.9:
            continue
        if d.get("isDipole") or d.get("pixelFlags_edge") or d.get("pixelFlags_nodataCenter"):
            continue
        if d.get("pixelFlags_saturatedCenter") or d.get("pixelFlags_interpolatedCenter"):
            continue
        if class_name in ("SN", "asteroid") and d.get("isNegative"):
            continue
        good.append(d)
    return max(good, key=lambda d: d["mjd"]) if good else None


def read_fits_primary(raw: bytes) -> np.ndarray:
    """Minimal reader for the primary image HDU of a FITS file."""
    while raw[:2] == b"\x1f\x8b":
        raw = gzip.decompress(raw)
    if not raw.startswith(b"SIMPLE"):
        raise ValueError("not a FITS file")
    header: dict[str, str] = {}
    offset = 0
    done = False
    while not done:
        block = raw[offset:offset + 2880]
        if len(block) < 2880:
            raise ValueError("truncated FITS header")
        offset += 2880
        for i in range(0, 2880, 80):
            card = block[i:i + 80].decode("ascii", "replace")
            key = card[:8].strip()
            if key == "END":
                done = True
                break
            if card[8:10] == "= ":
                header[key] = card[10:].split("/")[0].strip()
    bitpix = int(header["BITPIX"])
    naxis = int(header["NAXIS"])
    if naxis != 2:
        raise ValueError(f"expected 2-D image, got NAXIS={naxis}")
    nx, ny = int(header["NAXIS1"]), int(header["NAXIS2"])
    dtype = {8: ">u1", 16: ">i2", 32: ">i4", 64: ">i8", -32: ">f4", -64: ">f8"}[bitpix]
    count = nx * ny
    data = np.frombuffer(raw, dtype=dtype, count=count, offset=offset).astype(np.float64)
    data = data.reshape(ny, nx)
    data = data * float(header.get("BSCALE", 1)) + float(header.get("BZERO", 0))
    return data


def fetch_stamp(oid: str, measurement_id: str, stamp_type: str) -> np.ndarray:
    params = {
        "oid": oid,
        "measurement_id": measurement_id,
        "stamp_type": stamp_type,
        "file_format": "fits",
        "survey_id": SURVEY,
    }
    return read_fits_primary(http_get(STAMP_URL, params).content)


def robust_sigma(a: np.ndarray) -> float:
    med = np.median(a)
    return float(1.4826 * np.median(np.abs(a - med))) or float(np.std(a)) or 1.0


def to_png(gray_or_rgb: np.ndarray, path: Path) -> None:
    arr = np.flipud(gray_or_rgb)  # FITS row 0 is the bottom of the picture
    arr = np.repeat(np.repeat(arr, UPSCALE, axis=0), UPSCALE, axis=1)
    mode = "L" if arr.ndim == 2 else "RGB"
    Image.fromarray(arr.astype(np.uint8), mode=mode).save(path, optimize=True)


def render_stamps(new: np.ndarray, old: np.ndarray, diff: np.ndarray, base: Path) -> None:
    """Contrast-stretch cutouts into crisp PNGs.

    NEW and OLD are sky-subtracted and share one brightness scale, so a source
    that really got brighter still looks brighter. WHAT CHANGED uses its own
    symmetric scale: gold = got brighter, blue = got dimmer.
    """
    if new.shape != old.shape or new.shape != diff.shape:
        raise ValueError(f"stamp shapes differ: {new.shape} {old.shape} {diff.shape}")
    for name, a in (("new", new), ("old", old), ("diff", diff)):
        finite = np.isfinite(a)
        if finite.mean() < 0.8:
            raise ValueError(f"{name} stamp is mostly empty")
        if np.nanstd(a) == 0:
            raise ValueError(f"{name} stamp is blank")

    def clean(a: np.ndarray) -> np.ndarray:
        a = np.where(np.isfinite(a), a, np.nan)
        a = a - np.nanmedian(a)
        return np.nan_to_num(a, nan=0.0)

    n, o, d = clean(new), clean(old), np.nan_to_num(diff, nan=0.0)

    lo = -0.7 * robust_sigma(n)
    hi = max(np.percentile(n, 99.7), np.percentile(o, 99.7), lo + 1e-6)
    soft = 0.12 * (hi - lo)

    def stretch(a: np.ndarray) -> np.ndarray:
        x = np.clip(a - lo, 0, hi - lo)
        return 255 * np.arcsinh(x / soft) / np.arcsinh((hi - lo) / soft)

    to_png(stretch(n), base.with_name(base.name + "_new.png"))
    to_png(stretch(o), base.with_name(base.name + "_old.png"))

    d = d - np.median(d)
    noise = 1.5 * robust_sigma(d)
    m = max(np.percentile(np.abs(d), 99.5), 3 * noise, 1e-6)
    # Changes smaller than the noise fade into the background.
    t = np.sign(d) * np.clip((np.abs(d) - noise) / (m - noise), 0, 1)
    pos, neg = np.clip(t, 0, 1) ** 0.7, np.clip(-t, 0, 1) ** 0.7
    bg = np.array([18, 22, 40], dtype=np.float64)
    gold = np.array([255, 205, 70], dtype=np.float64)
    blue = np.array([80, 170, 255], dtype=np.float64)
    rgb = bg + pos[..., None] * (gold - bg) + neg[..., None] * (blue - bg)
    to_png(np.clip(rgb, 0, 255), base.with_name(base.name + "_diff.png"))


def flux_to_mag(flux) -> float | None:
    try:
        value = float(flux)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(value) or value <= 0:
        return None
    return round(AB_ZEROPOINT_NJY - 2.5 * math.log10(value), 2)


def ra_hms(deg: float) -> str:
    hours = (deg % 360.0) / 15.0
    whole = int(hours)
    minutes_f = (hours - whole) * 60.0
    minutes = int(minutes_f)
    seconds = (minutes_f - minutes) * 60.0
    if seconds >= 59.9995:
        seconds = 0.0
        minutes += 1
    if minutes >= 60:
        minutes = 0
        whole = (whole + 1) % 24
    return f"{whole:02d}:{minutes:02d}:{seconds:06.3f}"


def dec_dms(deg: float) -> str:
    sign = "+" if deg >= 0 else "-"
    value = abs(deg)
    whole = int(value)
    minutes_f = (value - whole) * 60.0
    minutes = int(minutes_f)
    seconds = (minutes_f - minutes) * 60.0
    if seconds >= 59.995:
        seconds = 0.0
        minutes += 1
    if minutes >= 60:
        minutes = 0
        whole += 1
    return f"{sign}{whole:02d}:{minutes:02d}:{seconds:05.2f}"


def tns_search_url(ra: float, dec: float) -> str:
    query = urlencode({
        "ra": f"{ra:.6f}",
        "decl": f"{dec:.6f}",
        "radius": str(TNS_RADIUS_ARCSEC),
        "coords_unit": "arcsec",
    })
    return f"{TNS_SEARCH_PAGE}?{query}"


def separation_arcsec(ra1: float, dec1: float, ra2: float, dec2: float) -> float:
    ra1r, dec1r, ra2r, dec2r = map(math.radians, (ra1, dec1, ra2, dec2))
    dra = ra2r - ra1r
    ddec = dec2r - dec1r
    hav = math.sin(ddec / 2) ** 2 + math.cos(dec1r) * math.cos(dec2r) * math.sin(dra / 2) ** 2
    return math.degrees(2 * math.asin(min(1.0, math.sqrt(hav)))) * 3600.0


def tns_download(name: str) -> bytes:
    last_exc: Exception | None = None
    for attempt in range(1, HTTP_RETRIES + 1):
        try:
            resp = session.get(
                TNS_CSV_BASE + name,
                headers={"User-Agent": TNS_GUEST_UA},
                timeout=HTTP_TIMEOUT,
            )
            if resp.status_code == 200 and resp.content[:2] == b"PK":
                return resp.content
            last_exc = UpstreamError(f"HTTP {resp.status_code} for {name}")
        except requests.RequestException as exc:
            last_exc = exc
        time.sleep(2 * attempt)
    raise UpstreamError(f"TNS catalog download failed for {name}: {last_exc}")


def parse_tns_csv(blob: bytes) -> tuple[str, list[dict]]:
    with zipfile.ZipFile(io.BytesIO(blob)) as archive:
        raw = archive.read(archive.namelist()[0]).decode("utf-8", "replace")
    lines = raw.splitlines()
    if len(lines) < 2:
        return lines[0] if lines else "", []
    stamp = lines[0].strip().strip('"')
    rows = list(csv.DictReader(lines[1:]))
    return stamp, rows


def catalog_time(stamp: str) -> datetime | None:
    text = stamp.split(" - ")[-1].strip()
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d"):
        try:
            return datetime.strptime(text, fmt).replace(tzinfo=timezone.utc)
        except ValueError:
            continue
    return None


def load_tns_catalog() -> tuple[list[dict], str]:
    """Download the public TNS CSV plus hourly deltas newer than that snapshot."""
    stamp, rows = parse_tns_csv(tns_download("tns_public_objects.csv.zip"))
    by_id = {row.get("objid") or f"{row.get('name_prefix')} {row.get('name')}": row for row in rows}
    snapshot = catalog_time(stamp)
    now = datetime.now(timezone.utc)
    # Hourly files overwrite on a 24-hour cycle, so keep only windows that end
    # after the daily snapshot and are not left over from yesterday.
    for hour in range(24):
        name = f"tns_public_objects_{hour:02d}.csv.zip"
        try:
            delta_stamp, delta_rows = parse_tns_csv(tns_download(name))
        except UpstreamError as exc:
            log(f"TNS hourly delta {name} unavailable ({exc})")
            continue
        end = catalog_time(delta_stamp)
        if snapshot and end and end <= snapshot:
            continue
        if end and now - end > timedelta(hours=26):
            continue
        for row in delta_rows:
            key = row.get("objid") or f"{row.get('name_prefix')} {row.get('name')}"
            by_id[key] = row
    catalog = []
    for row in by_id.values():
        try:
            catalog.append({
                "name": f"{(row.get('name_prefix') or '').strip()} {(row.get('name') or '').strip()}".strip(),
                "ra": float(row["ra"]),
                "dec": float(row["declination"]),
                "internal_names": row.get("internal_names") or "",
            })
        except (KeyError, TypeError, ValueError):
            continue
    if not catalog:
        raise UpstreamError("TNS catalog contained no usable coordinates")
    log(f"TNS catalog loaded: {len(catalog)} public objects (snapshot {stamp})")
    return catalog, stamp


def match_tns(ra: float, dec: float, catalog: list[dict] | None, oid: str | None = None) -> dict:
    result = {
        "tns_status": "check_manually",
        "tns_name": None,
        "tns_search_url": tns_search_url(ra, dec),
        "tns_sep_arcsec": None,
    }
    if catalog is None:
        return result
    best = None
    best_sep = TNS_RADIUS_ARCSEC
    # Coarse declination gate keeps the 200k-row scan cheap.
    dec_pad = TNS_RADIUS_ARCSEC / 3600.0
    oid_token = (oid or "").strip()
    oid_pattern = re.compile(rf"(?<![A-Za-z0-9]){re.escape(oid_token)}(?![A-Za-z0-9])") if oid_token else None
    for row in catalog:
        if oid_pattern and oid_pattern.search(row.get("internal_names") or ""):
            sep = separation_arcsec(ra, dec, row["ra"], row["dec"])
            best = row
            best_sep = sep
            break
        if abs(row["dec"] - dec) > dec_pad:
            continue
        sep = separation_arcsec(ra, dec, row["ra"], row["dec"])
        if sep <= best_sep:
            best = row
            best_sep = sep
    if best:
        result["tns_status"] = "known"
        result["tns_name"] = best["name"] or None
        result["tns_sep_arcsec"] = round(best_sep, 2)
    else:
        result["tns_status"] = "unclaimed"
    return result


def mjd_to_utc(mjd: float) -> datetime:
    return datetime.fromtimestamp((mjd - 40587.0) * 86400.0, tz=timezone.utc)


def human_utc(dt: datetime) -> str:
    return dt.strftime("%b %d, %Y at %H:%M UTC").replace(" 0", " ")


def build_item(obj: dict, det: dict, survey: str) -> dict:
    oid = str(obj["oid"])
    pct = int(round(100 * float(obj["probability"])))
    observed = mjd_to_utc(float(det["mjd"]))
    if survey == "ZTF":
        band = ZTF_FID.get(int(det["fid"])) if det.get("fid") is not None else None
        mag = None
        try:
            mag = round(float(det["magpsf"]), 2)
        except (TypeError, ValueError, KeyError):
            mag = None
        candid = str(det["candid"])
        explorer = ZTF_EXPLORER_URL.format(oid=oid)
        survey_label = "ZTF"
    else:
        band = det.get("band_map", {}).get(str(det.get("band")))
        mag = flux_to_mag(det.get("psfFlux"))
        candid = str(det["measurement_id"])
        explorer = EXPLORER_URL.format(oid=oid)
        survey_label = "Rubin"
    ra = round(float(det["ra"]), 6)
    dec = round(float(det["dec"]), 6)
    first_mjd = float(obj.get("firstmjd") or det["mjd"])
    last_mjd = float(obj.get("lastmjd") or det["mjd"])
    ndet = int(obj.get("n_det") or obj.get("ndet") or 0)
    discovery = mjd_to_utc(first_mjd)
    return {
        "id": oid,
        "oid": oid,
        "candid": candid,
        "object_type": "Supernova candidate",
        "raw_class": "SN",
        "confidence_pct": pct,
        "probability": round(float(obj["probability"]), 4),
        "ra": ra,
        "dec": dec,
        "ra_deg": ra,
        "dec_deg": dec,
        "ra_hms": ra_hms(ra),
        "dec_dms": dec_dms(dec),
        "ndet": ndet,
        "magnitude": mag,
        "mag_latest": mag,
        "first_mjd": round(first_mjd, 5),
        "last_mjd": round(last_mjd, 5),
        "discovery_utc": discovery.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "discovery_jd": round(first_mjd + 2400000.5, 5),
        "first_seen_utc": discovery.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "last_seen_utc": mjd_to_utc(last_mjd).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "observed_at": {
            "utc_iso": observed.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "human": human_utc(observed),
            "mjd": round(float(det["mjd"]), 5),
        },
        "filter_band": BAND_NAMES.get(band, band) if band else None,
        "survey": survey_label,
        "broker": "ALeRCE",
        "broker_url": explorer,
        "img_new": f"{STAMP_URL_PREFIX}{oid}_new.png",
        "img_old": f"{STAMP_URL_PREFIX}{oid}_old.png",
        "img_diff": f"{STAMP_URL_PREFIX}{oid}_diff.png",
        "explorer_url": explorer,
        "alerce_url": explorer,
        "tns_status": "check_manually",
        "tns_name": None,
        "tns_search_url": tns_search_url(ra, dec),
        "tns_sep_arcsec": None,
    }


def enrich_with_tns(items: list[dict]) -> dict:
    try:
        catalog, stamp = load_tns_catalog()
        status = "ok"
    except (UpstreamError, zipfile.BadZipFile, csv.Error, OSError) as exc:
        log(f"TNS public catalog unavailable ({exc}); marking candidates for a manual check.")
        catalog, stamp, status = None, None, "manual_required"
    for item in items:
        item.update(match_tns(item["ra"], item["dec"], catalog, item.get("oid")))
    return {"tns_check": status, "tns_catalog_stamp": stamp, "tns_catalog_size": len(catalog or [])}


def try_lsst(obj: dict, staging: Path) -> dict | None:
    oid = str(obj["oid"])
    try:
        det = best_detection(oid, "SN")
        if det is None:
            log(f"  skip {oid}: no clean detection with stamps")
            return None
        mid = str(det["measurement_id"])
        arrays = {k: fetch_stamp(oid, mid, v) for k, v in STAMP_TYPES.items()}
        render_stamps(arrays["new"], arrays["old"], arrays["diff"], staging / oid)
        item = build_item(obj, det, "Rubin")
        if item["ndet"] < 1:
            item["ndet"] = 1
        return item
    except (UpstreamError, ValueError, KeyError, OSError) as exc:
        log(f"  skip {oid}: {exc}")
        for p in staging.glob(f"{oid}_*.png"):
            p.unlink()
        return None


def list_ztf_candidates() -> list[dict]:
    params = {
        "class": "SN",
        "probability": MIN_PROBABILITY,
        "page_size": 100,
        # Ordering ZTF by firstmjd currently returns HTTP 500. lastmjd works,
        # and rank_candidates then keeps only recently discovered objects.
        "order_by": "lastmjd",
        "order_mode": "DESC",
    }
    payload = http_get(ZTF_OBJECTS_URL, params).json()
    items = payload.get("items", []) if isinstance(payload, dict) else []
    if not items:
        return []
    current = now_mjd()
    recent = [
        i for i in items
        if i.get("lastmjd") is not None and current - float(i["lastmjd"]) <= MAX_AGE_DAYS
    ]
    return rank_candidates(recent)


def best_ztf_detection(oid: str) -> dict | None:
    dets = http_get(ZTF_DETECTIONS_URL.format(oid=oid), {}).json()
    good = []
    for d in dets if isinstance(dets, list) else []:
        if not d.get("has_stamp"):
            continue
        if d.get("isdiffpos") in (0, "0", False, "f"):
            continue
        if d.get("rb") is not None and float(d["rb"]) < 0.5:
            continue
        good.append(d)
    return max(good, key=lambda d: float(d["mjd"])) if good else None


def fetch_ztf_stamp(oid: str, candid: str, stamp_type: str) -> np.ndarray:
    params = {"oid": oid, "candid": candid, "type": stamp_type, "format": "fits"}
    return read_fits_primary(http_get(ZTF_STAMP_URL, params).content)


def try_ztf(obj: dict, staging: Path) -> dict | None:
    oid = str(obj["oid"])
    try:
        det = best_ztf_detection(oid)
        if det is None:
            log(f"  skip {oid}: no clean ZTF detection with stamps")
            return None
        candid = str(det["candid"])
        arrays = {
            "new": fetch_ztf_stamp(oid, candid, "science"),
            "old": fetch_ztf_stamp(oid, candid, "template"),
            "diff": fetch_ztf_stamp(oid, candid, "difference"),
        }
        render_stamps(arrays["new"], arrays["old"], arrays["diff"], staging / oid)
        item = build_item(obj, det, "ZTF")
        if item["ndet"] < 1:
            item["ndet"] = 1
        return item
    except (UpstreamError, ValueError, KeyError, OSError) as exc:
        log(f"  skip {oid}: {exc}")
        for p in staging.glob(f"{oid}_*.png"):
            p.unlink()
        return None


def collect(staging: Path) -> tuple[list[dict], dict]:
    classifier, version = "unavailable", "unknown"
    lsst_pool: list[dict] = []
    ztf_pool: list[dict] = []
    try:
        classifier, version = pick_classifier()
        log(f"LSST classifier: {classifier} v{version}")
        lsst_pool = list_candidates(classifier, "SN")
        log(f"LSST SN: {len(lsst_pool)} recent candidates >= {MIN_PROBABILITY:.0%}")
    except UpstreamError as exc:
        log(f"LSST query failed ({exc})")
    try:
        ztf_pool = list_ztf_candidates()
        log(f"ZTF SN: {len(ztf_pool)} recent candidates >= {MIN_PROBABILITY:.0%}")
    except UpstreamError as exc:
        log(f"ZTF query failed ({exc})")
    if not lsst_pool and not ztf_pool:
        raise UpstreamError("no candidates returned from LSST or ZTF")

    items: list[dict] = []
    used: set[str] = set()

    def take(pool: list[dict], want: int, survey: str) -> None:
        got = 0
        while pool and got < want and len(items) < TARGET_TOTAL:
            obj = pool.pop(0)
            oid = str(obj["oid"])
            if oid in used:
                continue
            used.add(oid)
            item = try_lsst(obj, staging) if survey == "Rubin" else try_ztf(obj, staging)
            if item:
                items.append(item)
                got += 1
                log(f"  + {survey} {oid} ({item['confidence_pct']}%)")

    take(lsst_pool, LSST_TARGET, "Rubin")
    take(ztf_pool, ZTF_TARGET, "ZTF")
    take(lsst_pool, TARGET_TOTAL - len(items), "Rubin")
    take(ztf_pool, TARGET_TOTAL - len(items), "ZTF")
    if not items:
        raise UpstreamError("no candidates had usable cutouts")

    tns_meta = enrich_with_tns(items)
    meta = {
        "classifier_name": classifier,
        "classifier_version": version,
        "surveys": sorted({item["survey"] for item in items}),
        **tns_meta,
    }
    return items, meta


def existing_dataset_ok() -> bool:
    try:
        data = json.loads(OUT_JSON.read_text())
        return bool(data.get("items"))
    except (OSError, ValueError):
        pass
    try:
        data = json.loads(OUT_SNAPSHOT.read_text())
        return bool(data.get("items"))
    except (OSError, ValueError):
        return False


def publish(items: list[dict], meta: dict, staging: Path) -> None:
    STAMP_DIR.mkdir(parents=True, exist_ok=True)
    keep = {Path(i[k]).name for i in items for k in ("img_new", "img_old", "img_diff")}
    for f in STAMP_DIR.glob("*.png"):
        if f.name not in keep:
            f.unlink()
    for name in keep:
        shutil.copyfile(staging / name, STAMP_DIR / name)

    now = datetime.now(timezone.utc)
    status_order = {"unclaimed": 0, "check_manually": 1, "known": 2}
    items.sort(key=lambda i: (status_order.get(i["tns_status"], 9), -i["ndet"], -i["confidence_pct"]))
    checked = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    surveys = meta.get("surveys") or []
    doc = {
        "schema_version": 3,
        "updated_at_utc": checked,
        "last_checked_utc": checked,
        "updated_at_human": human_utc(now),
        "source_broker": SOURCE_BROKER,
        "source_broker_url": "https://alerce.online/",
        "source_survey": " and ".join(surveys) if surveys else SOURCE_SURVEY,
        "source_survey_url": "https://rubinobservatory.org/",
        "classifier": {"classifier_name": meta.get("classifier_name"), "classifier_version": meta.get("classifier_version")},
        "tns_check": meta.get("tns_check", "manual_required"),
        "tns_catalog_stamp": meta.get("tns_catalog_stamp"),
        "selection": {
            "min_confidence_pct": int(MIN_PROBABILITY * 100),
            "max_age_days": MAX_AGE_DAYS,
            "max_discovery_age_days": MAX_DISCOVERY_AGE_DAYS,
            "tns_radius_arcsec": TNS_RADIUS_ARCSEC,
            "tns_checked": meta.get("tns_check") == "ok",
            "note": "Automated supernova-candidate alerts. A missing TNS match is not an official discovery until a person checks the pictures and submits a report.",
        },
        "items": items,
    }
    text = json.dumps(doc, indent=2, ensure_ascii=False) + "\n"
    tmp = OUT_JSON.with_suffix(".json.tmp")
    tmp.write_text(text)
    tmp.replace(OUT_JSON)
    OUT_SNAPSHOT.parent.mkdir(parents=True, exist_ok=True)
    snap_tmp = OUT_SNAPSHOT.with_suffix(".json.tmp")
    snap_tmp.write_text(text)
    snap_tmp.replace(OUT_SNAPSHOT)


def main() -> int:
    with tempfile.TemporaryDirectory() as tmp:
        staging = Path(tmp)
        try:
            items, meta = collect(staging)
        except UpstreamError as exc:
            items, meta = [], {}
            log(f"ERROR: broker unreachable or empty: {exc}")
        if not items:
            if existing_dataset_ok():
                log("No new usable candidates; keeping the last good discoveries.json.")
                return 0
            log("ERROR: no usable candidates and no existing discoveries.json to keep.")
            return 1
        publish(items, meta, staging)
    counts: dict[str, int] = {}
    for i in items:
        key = f"{i['survey']}:{i['tns_status']}"
        counts[key] = counts.get(key, 0) + 1
    log(f"Wrote {len(items)} discoveries {counts} to {OUT_JSON.name}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
