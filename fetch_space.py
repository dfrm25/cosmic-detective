#!/usr/bin/env python3
"""Cosmic Detective data engine.

Pulls a small batch of recent, high-confidence Vera C. Rubin Observatory (LSST)
alerts from the free, keyless ALeRCE multi-survey API, saves their
NEW / OLD / WHAT-CHANGED cutouts as kid-readable PNGs in ./assets/stamps/, and
writes ./discoveries.json for the static web app.

If the broker is unreachable or returns nothing usable, the last good
discoveries.json and stamps are left untouched.
"""

from __future__ import annotations

import gzip
import json
import shutil
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import requests
from PIL import Image

ROOT = Path(__file__).resolve().parent
OUT_JSON = ROOT / "discoveries.json"
STAMP_DIR = ROOT / "assets" / "stamps"
STAMP_URL_PREFIX = "./assets/stamps/"

# Same endpoints the official `alerce` Python client (v2.4.0) uses for survey="lsst".
API = "https://api-lsst.alerce.online"
OBJECTS_URL = f"{API}/object_api/list_objects"
DETECTIONS_URL = f"{API}/lightcurve_api/detections"
CLASSIFIERS_URL = f"{API}/classifier_api/classifiers"
STAMP_URL = f"{API}/stamps_api/stamp"
EXPLORER_URL = "https://lsst.alerce.online/object/{oid}?survey=lsst"

SURVEY = "lsst"
RUBIN_SURVEY_ID = 1
FALLBACK_CLASSIFIER = "stamp_classifier_rubin_beta_20260421"

SOURCE_BROKER = "ALeRCE (Automatic Learning for the Rapid Classification of Events)"
SOURCE_SURVEY = "Vera C. Rubin Observatory - Legacy Survey of Space and Time (LSST)"

MIN_PROBABILITY = 0.7
MAX_AGE_DAYS = 3.0
TARGET_TOTAL = 12
# (broker class, how many we want). Supernova candidates lead; leftovers are
# back-filled with more supernova candidates.
CLASS_PLAN = [("SN", 8), ("asteroid", 2), ("VS", 2)]

STAMP_TYPES = {"new": "cutoutScience", "old": "cutoutTemplate", "diff": "cutoutDifference"}
UPSCALE = 8

HTTP_TIMEOUT = 45
HTTP_RETRIES = 3
POLITE_DELAY_S = 0.25

RARITY_RULES = [
    {"rarity": "Ultra-Rare", "min_confidence_pct": 99},
    {"rarity": "Rare", "min_confidence_pct": 97},
    {"rarity": "Common", "min_confidence_pct": 0},
]

CLASS_INFO = {
    "SN": {
        "object_type": "Supernova Candidate",
        "summaries": [
            "A brand-new speck of light popped up in a faraway galaxy - it might be a giant star that just exploded!",
            "Something got much brighter here since the old picture - it could be a star blowing up in a supernova!",
            "Look closely: a new dot of light appeared that wasn't there before - maybe a far-away star going BOOM!",
        ],
    },
    "asteroid": {
        "object_type": "Moving Space Rock Candidate",
        "summaries": [
            "A dot showed up that isn't in the old picture - it might be an asteroid zooming through our Solar System!",
            "This little light wasn't here before - it could be a space rock passing by on its trip around the Sun!",
        ],
    },
    "VS": {
        "object_type": "Twinkling Star Candidate",
        "summaries": [
            "This star changed its brightness between pictures - it might be a star that pulses or flickers on its own!",
            "Compare the star in the middle: it looks brighter or dimmer than before - maybe a variable star!",
        ],
    },
    "AGN": {
        "object_type": "Hungry Black Hole Candidate",
        "summaries": [
            "The center of a galaxy changed brightness - a giant black hole there might be gobbling up gas!",
        ],
    },
}

BAND_NAMES = {"u": "ultraviolet (u)", "g": "green (g)", "r": "red (r)",
              "i": "near-infrared (i)", "z": "infrared (z)", "y": "infrared (y)"}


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
    return sorted(recent, key=lambda i: i["probability"], reverse=True)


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


def rarity_for(pct: int) -> str:
    for rule in RARITY_RULES:
        if pct >= rule["min_confidence_pct"]:
            return rule["rarity"]
    return "Common"


def mjd_to_utc(mjd: float) -> datetime:
    return datetime.fromtimestamp((mjd - 40587.0) * 86400.0, tz=timezone.utc)


def human_utc(dt: datetime) -> str:
    return dt.strftime("%b %d, %Y at %H:%M UTC").replace(" 0", " ")


def build_item(obj: dict, det: dict, class_name: str) -> dict:
    oid = str(obj["oid"])
    info = CLASS_INFO.get(class_name, {"object_type": f"{class_name} Candidate",
                                       "summaries": ["Something changed between the old and new pictures!"]})
    pct = int(round(100 * float(obj["probability"])))
    observed = mjd_to_utc(float(det["mjd"]))
    band = det.get("band_map", {}).get(str(det.get("band")))
    summary = info["summaries"][int(oid[-4:]) % len(info["summaries"])]
    return {
        "id": oid,
        "candid": str(det["measurement_id"]),
        "object_type": info["object_type"],
        "raw_class": class_name,
        "rarity": rarity_for(pct),
        "confidence_pct": pct,
        "ra": round(float(det["ra"]), 5),
        "dec": round(float(det["dec"]), 5),
        "observed_at": {
            "utc_iso": observed.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "human": human_utc(observed),
            "mjd": round(float(det["mjd"]), 5),
        },
        "filter_band": BAND_NAMES.get(band, band) if band else None,
        "kid_summary": summary,
        "img_new": f"{STAMP_URL_PREFIX}{oid}_new.png",
        "img_old": f"{STAMP_URL_PREFIX}{oid}_old.png",
        "img_diff": f"{STAMP_URL_PREFIX}{oid}_diff.png",
        "explorer_url": EXPLORER_URL.format(oid=oid),
    }


def try_candidate(obj: dict, class_name: str, staging: Path) -> dict | None:
    oid = str(obj["oid"])
    try:
        det = best_detection(oid, class_name)
        if det is None:
            log(f"  skip {oid}: no clean detection with stamps")
            return None
        mid = str(det["measurement_id"])
        arrays = {k: fetch_stamp(oid, mid, v) for k, v in STAMP_TYPES.items()}
        render_stamps(arrays["new"], arrays["old"], arrays["diff"], staging / oid)
        return build_item(obj, det, class_name)
    except (UpstreamError, ValueError, KeyError, OSError) as exc:
        log(f"  skip {oid}: {exc}")
        for p in staging.glob(f"{oid}_*.png"):
            p.unlink()
        return None


def collect(staging: Path) -> tuple[list[dict], dict]:
    classifier, version = pick_classifier()
    log(f"classifier: {classifier} v{version}")
    pools: dict[str, list[dict]] = {}
    for class_name, _ in CLASS_PLAN:
        try:
            pools[class_name] = list_candidates(classifier, class_name)
            log(f"{class_name}: {len(pools[class_name])} recent candidates >= {MIN_PROBABILITY:.0%}")
        except UpstreamError as exc:
            log(f"{class_name}: query failed ({exc})")
            pools[class_name] = []
    if not any(pools.values()):
        raise UpstreamError("no candidates returned for any class")

    items: list[dict] = []
    used: set[str] = set()

    def take(class_name: str, want: int) -> None:
        got = 0
        pool = pools.get(class_name, [])
        while pool and got < want and len(items) < TARGET_TOTAL:
            obj = pool.pop(0)
            oid = str(obj["oid"])
            if oid in used:
                continue
            used.add(oid)
            item = try_candidate(obj, class_name, staging)
            if item:
                items.append(item)
                got += 1
                log(f"  + {class_name} {oid} ({item['confidence_pct']}%)")

    for class_name, want in CLASS_PLAN:
        take(class_name, want)
    take("SN", TARGET_TOTAL - len(items))

    meta = {"classifier_name": classifier, "classifier_version": version}
    return items, meta


def existing_dataset_ok() -> bool:
    try:
        data = json.loads(OUT_JSON.read_text())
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
    rarity_order = {"Ultra-Rare": 0, "Rare": 1, "Common": 2}
    items.sort(key=lambda i: (rarity_order[i["rarity"]], -i["confidence_pct"]))
    doc = {
        "schema_version": 1,
        "updated_at_utc": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "updated_at_human": human_utc(now),
        "source_broker": SOURCE_BROKER,
        "source_broker_url": "https://alerce.online/",
        "source_survey": SOURCE_SURVEY,
        "source_survey_url": "https://rubinobservatory.org/",
        "classifier": meta,
        "selection": {
            "min_confidence_pct": int(MIN_PROBABILITY * 100),
            "max_age_days": MAX_AGE_DAYS,
            "note": "Automated candidate alerts from a machine-learning stamp classifier. Not confirmed discoveries.",
        },
        "rarity_rules": RARITY_RULES,
        "items": items,
    }
    tmp = OUT_JSON.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(doc, indent=2, ensure_ascii=False) + "\n")
    tmp.replace(OUT_JSON)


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
        counts[i["raw_class"]] = counts.get(i["raw_class"], 0) + 1
    log(f"Wrote {len(items)} discoveries {counts} to {OUT_JSON.name}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
