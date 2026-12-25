(() => {
  "use strict";

  const DATA_URLS = ["./data/latest-alerts.json", "./discoveries.json"];
  const STORE_KEY = "cosmicDetective.v1";
  const BLINK_MS = 900;
  const SITE_LABEL = "dfrm25.github.io/cosmic-detective";
  const RANKS = [
    { name: "Space Rookie", min: 0 },
    { name: "Star Scout", min: 3 },
    { name: "Supernova Sleuth", min: 8 },
    { name: "Galaxy Ranger", min: 15 },
    { name: "Cosmic Legend", min: 30 },
  ];
  const VOTE_LABELS = { real: "Real Space Event!", glitch: "Looks Like a Glitch", unsure: "Not Sure" };
  const STAMP_LABELS = { real: "Real!", glitch: "Glitch", unsure: "Hmm?" };
  const RARITY_COLORS = {
    "Ultra-Rare": ["#ffd34d", "#ff6fae", "#9b7bff", "#56b4ff"],
    Rare: ["#56b4ff", "#7fd0ff", "#56b4ff", "#3c7bff"],
    Common: ["#8c96c8", "#c4cbef", "#8c96c8", "#6b74a8"],
  };
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const $ = (sel, root = document) => root.querySelector(sel);

  // ---------- Saved progress (localStorage) ----------
  function loadStore() {
    try {
      const s = JSON.parse(localStorage.getItem(STORE_KEY) || "{}");
      return { votes: s.votes || {}, nicknames: s.nicknames || {}, sound: !!s.sound, protocol: s.protocol || {}, wall: s.wall || {} };
    } catch {
      return { votes: {}, nicknames: {}, sound: false, protocol: {}, wall: {} };
    }
  }
  const store = loadStore();
  function saveStore() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(store));
    } catch {
      toast("Couldn't save on this device (private browsing?)");
    }
  }

  // ---------- Sound effects (Web Audio, no files) ----------
  const sound = {
    ctx: null,
    ensure() {
      if (!this.ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return null;
        this.ctx = new AC();
      }
      if (this.ctx.state === "suspended") this.ctx.resume();
      return this.ctx;
    },
    tone(freq, start, dur, type = "sine", gain = 0.12) {
      const ctx = this.ctx;
      const t0 = ctx.currentTime + start;
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, t0);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(gain, t0 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      osc.connect(g).connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + dur + 0.05);
    },
    play(name) {
      if (!store.sound || !this.ensure()) return;
      const t = (f, s, d, ty, g) => this.tone(f, s, d, ty, g);
      switch (name) {
        case "real": [523, 659, 784, 1047].forEach((f, i) => t(f, i * 0.08, 0.3, "triangle")); break;
        case "glitch": t(220, 0, 0.18, "square", 0.05); t(165, 0.12, 0.25, "square", 0.05); break;
        case "unsure": t(440, 0, 0.12, "sine"); t(392, 0.12, 0.2, "sine"); break;
        case "rank": [392, 523, 659, 784, 1047, 1319].forEach((f, i) => t(f, i * 0.09, 0.45, "triangle", 0.1)); break;
        case "on": t(880, 0, 0.15, "sine", 0.08); t(1320, 0.1, 0.25, "sine", 0.08); break;
        case "flip": t(1200, 0, 0.05, "sine", 0.03); break;
        case "share": t(660, 0, 0.12, "triangle"); t(990, 0.1, 0.25, "triangle"); break;
      }
    },
  };

  // ---------- Helpers ----------
  let toastTimer;
  function toast(msg) {
    const el = $("#toast");
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
  }

  function fmtLocal(iso, opts) {
    const d = new Date(iso);
    if (isNaN(d)) return "";
    return d.toLocaleString(undefined, opts || { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
  }

  function timeAgo(iso) {
    const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
    if (!isFinite(mins)) return "";
    if (mins < 2) return "just now";
    if (mins < 60) return `${mins} min ago`;
    const hrs = Math.round(mins / 60);
    if (hrs < 48) return `${hrs} hour${hrs === 1 ? "" : "s"} ago`;
    return `${Math.round(hrs / 24)} days ago`;
  }

  function sexagesimal(deg, hours) {
    let v = hours ? deg / 15 : Math.abs(deg);
    const a = Math.floor(v);
    v = (v - a) * 60;
    const b = Math.floor(v);
    const c = ((v - b) * 60).toFixed(1);
    const pad = (n) => String(n).padStart(2, "0");
    if (hours) return `${pad(a)}h ${pad(b)}m ${pad(c)}s`;
    return `${deg < 0 ? "-" : "+"}${pad(a)}° ${pad(b)}′ ${pad(c)}″`;
  }

  function coordsShort(item) {
    const dec = item.dec >= 0 ? `+${item.dec.toFixed(2)}` : item.dec.toFixed(2);
    return `RA ${item.ra.toFixed(2)}°, Dec ${dec}°`;
  }

  function stats() {
    const votes = Object.values(store.votes);
    return {
      checked: votes.length,
      real: votes.filter((v) => v.vote === "real").length,
      glitch: votes.filter((v) => v.vote === "glitch").length,
    };
  }

  function rankFor(checked) {
    let idx = 0;
    RANKS.forEach((r, i) => { if (checked >= r.min) idx = i; });
    return idx;
  }

  // ---------- Passport ----------
  let lastRankIdx = null;
  function renderPassport() {
    const s = stats();
    $("#statChecked").textContent = s.checked;
    $("#statReal").textContent = s.real;
    $("#statGlitch").textContent = s.glitch;
    const idx = rankFor(s.checked);
    const rank = RANKS[idx];
    const next = RANKS[idx + 1];
    $("#rankName").textContent = rank.name;
    const badge = $("#rankBadge");
    badge.textContent = idx + 1;
    let pct = 100;
    if (next) {
      pct = Math.round(((s.checked - rank.min) / (next.min - rank.min)) * 100);
      const left = next.min - s.checked;
      $("#nextRank").textContent = `${left} more mystery${left === 1 ? "" : "s"} to become a ${next.name}!`;
    } else {
      $("#nextRank").textContent = "Top rank reached - you're a legend!";
    }
    $("#rankBar").style.width = `${pct}%`;
    $("#rankProgress").setAttribute("aria-valuenow", String(pct));
    if (lastRankIdx !== null && idx > lastRankIdx) {
      badge.classList.remove("bump");
      void badge.offsetWidth;
      badge.classList.add("bump");
      sound.play("rank");
      toast(`Rank up! You're now a ${rank.name}!`);
    }
    lastRankIdx = idx;
  }

  // ---------- Cards ----------
  const cards = new Map();
  let data = null;
  let activeFilter = "all";

  function currentMode(state) {
    return state.diff ? "diff" : state.showNew ? "new" : "old";
  }

  function setFrame(c) {
    const mode = currentMode(c.state);
    c.el.querySelectorAll(".panel").forEach((panel) => {
      panel.classList.toggle("active", panel.dataset.mode === mode);
    });
    c.el.querySelectorAll(".mode-toggle [data-mode]").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(btn.dataset.mode === mode));
    });
    const diffBtn = c.el.querySelector(".viewer-controls .diff");
    if (diffBtn) diffBtn.setAttribute("aria-pressed", String(!!c.state.diff));
  }

  function showMode(c, mode) {
    c.state.playing = false;
    c.state.diff = mode === "diff";
    c.state.showNew = mode !== "old";
    updatePlayBtn(c);
    setFrame(c);
  }

  const smoothCache = new Map();
  function smoothStamp(src) {
    if (smoothCache.has(src)) return Promise.resolve(smoothCache.get(src));
    return new Promise((resolve) => {
      const im = new Image();
      im.onload = () => {
        try {
          // Stamps are saved as 8x nearest-neighbor enlargements of the real 30x30 alert.
          // Average back to those 30x30 pixels, then scale up smoothly for display only.
          const small = document.createElement("canvas");
          small.width = 30;
          small.height = 30;
          const sctx = small.getContext("2d");
          sctx.imageSmoothingEnabled = true;
          sctx.imageSmoothingQuality = "high";
          sctx.drawImage(im, 0, 0, 30, 30);
          const big = document.createElement("canvas");
          big.width = 240;
          big.height = 240;
          const bctx = big.getContext("2d");
          bctx.imageSmoothingEnabled = true;
          bctx.imageSmoothingQuality = "high";
          bctx.drawImage(small, 0, 0, 240, 240);
          const url = big.toDataURL("image/png");
          smoothCache.set(src, url);
          resolve(url);
        } catch {
          resolve(src);
        }
      };
      im.onerror = () => resolve(src);
      im.src = src;
    });
  }

  function paintStamps(c) {
    const raw = c.el.classList.contains("raw-pixels");
    c.el.querySelectorAll(".stamp").forEach((img) => {
      const src = img.dataset.src;
      if (!src) return;
      if (raw) {
        img.src = src;
        return;
      }
      smoothStamp(src).then((url) => {
        if (!c.el.classList.contains("raw-pixels") && img.dataset.src === src) img.src = url;
      });
    });
  }

  function setPixelMode(c, raw) {
    c.el.classList.toggle("raw-pixels", raw);
    c.el.querySelector(".smooth").setAttribute("aria-pressed", String(!raw));
    c.el.querySelector(".raw-pixels").setAttribute("aria-pressed", String(raw));
    paintStamps(c);
  }

  function bindSwipe(c) {
    const stage = c.el.querySelector(".panels");
    let startX = null;
    stage.addEventListener("pointerdown", (e) => { startX = e.clientX; });
    stage.addEventListener("pointerup", (e) => {
      if (startX == null) return;
      const dx = e.clientX - startX;
      startX = null;
      if (Math.abs(dx) < 40) return;
      const order = ["old", "new", "diff"];
      const i = order.indexOf(currentMode(c.state));
      const next = dx < 0 ? Math.min(2, i + 1) : Math.max(0, i - 1);
      showMode(c, order[next]);
    });
  }

  function aladinCutoutUrl(item) {
    const q = new URLSearchParams({
      hips: "CDS/P/DSS2/color",
      format: "jpg",
      width: "256",
      height: "256",
      fov: "0.08",
      projection: "TAN",
      coordsys: "icrs",
      ra: String(item.ra),
      dec: String(item.dec),
    });
    return `https://alasky.cds.unistra.fr/hips-image-services/hips2fits?${q}`;
  }

  function loadWiderSky(c) {
    const item = c.item;
    const img = c.el.querySelector(".wider-img");
    const fallback = c.el.querySelector(".wider-fallback");
    c.el.querySelector(".legacy-link").href = `https://www.legacysurvey.org/viewer?ra=${item.ra}&dec=${item.dec}&layer=ls-dr10&zoom=14`;
    c.el.querySelector(".aladin-link").href = `https://aladin.cds.unistra.fr/AladinLite/?target=${encodeURIComponent(item.ra + " " + item.dec)}&fov=0.12&survey=P%2FDSS2%2Fcolor`;

    // Legacy Survey often has no CORS headers, and many Rubin fields sit south of
    // its map and return a blank square. Show a CORS-friendly all-sky cutout, and
    // keep the Legacy Survey link for anyone who wants that viewer.
    img.onload = () => {
      img.hidden = false;
      fallback.hidden = false;
      fallback.textContent = "Wider all-sky picture. Open Legacy Survey below if this spot is on that map.";
    };
    img.onerror = () => {
      img.hidden = true;
      fallback.hidden = false;
      fallback.textContent = "The wider picture could not load. Use the links below to open the real sky map.";
    };
    img.src = aladinCutoutUrl(item);
  }

  function watchWiderSky(c) {
    const box = c.el.querySelector(".wider-sky");
    if (!("IntersectionObserver" in window)) {
      loadWiderSky(c);
      return;
    }
    const io = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        io.disconnect();
        loadWiderSky(c);
      }
    }, { rootMargin: "240px" });
    io.observe(box);
  }

  function cutoutDataUrl(card) {
    try {
      const img = card.images.new;
      if (!img.complete || !img.naturalWidth) return card.item.img_new;
      const cv = document.createElement("canvas");
      cv.width = img.naturalWidth;
      cv.height = img.naturalHeight;
      cv.getContext("2d").drawImage(img, 0, 0);
      return cv.toDataURL("image/png");
    } catch {
      return card.item.img_new;
    }
  }

  function saveToWall(card) {
    const item = card.item;
    store.wall[item.id] = {
      oid: item.oid || item.id,
      nickname: store.nicknames[item.id] || null,
      class_label: item.class_label || item.object_type,
      date: item.first_seen_utc || (item.observed_at && item.observed_at.utc_iso) || new Date().toISOString(),
      cutout: cutoutDataUrl(card),
      alerce_url: item.alerce_url || item.explorer_url,
      tns_search_url: item.tns_search_url || null,
      wall_key: item.id,
      saved_at: new Date().toISOString(),
    };
    saveStore();
    renderWall();
  }

  function renderWall() {
    const grid = $("#wallGrid");
    const empty = $("#wallEmpty");
    if (!grid || !empty) return;
    const entries = Object.values(store.wall || {});
    grid.textContent = "";
    empty.hidden = entries.length > 0;
    entries.sort((a, b) => String(b.saved_at || "").localeCompare(String(a.saved_at || "")));
    entries.forEach((entry) => {
      const card = document.createElement("article");
      card.className = "wall-card";
      const img = document.createElement("img");
      img.src = entry.cutout || "";
      img.alt = entry.nickname || entry.class_label || "Saved mystery";
      const title = document.createElement("h3");
      title.textContent = entry.nickname ? `"${entry.nickname}"` : "Saved mystery";
      const meta = document.createElement("p");
      meta.textContent = `${entry.class_label || ""} · ${entry.oid || ""}`;
      const when = document.createElement("p");
      when.textContent = entry.date ? fmtLocal(entry.date, { month: "short", day: "numeric", year: "numeric" }) : "";
      const links = document.createElement("p");
      links.className = "wall-links";
      if (entry.alerce_url) {
        const a = document.createElement("a");
        a.href = entry.alerce_url;
        a.target = "_blank";
        a.rel = "noopener";
        a.textContent = "ALeRCE";
        links.append(a);
      }
      if (entry.tns_search_url) {
        const a = document.createElement("a");
        a.href = entry.tns_search_url;
        a.target = "_blank";
        a.rel = "noopener";
        a.textContent = "TNS";
        links.append(document.createTextNode(" · "), a);
      }
      const del = document.createElement("button");
      del.type = "button";
      del.className = "btn small ghost";
      del.textContent = "Delete";
      del.addEventListener("click", () => {
        delete store.wall[entry.wall_key || entry.oid];
        saveStore();
        renderWall();
        toast("Removed from your Discovery Wall");
      });
      card.append(img, title, meta, when, links, del);
      grid.append(card);
    });
  }

  function updatePlayBtn(c) {
    const btn = c.el.querySelector(".play");
    btn.textContent = c.state.playing ? "Pause" : "Play";
    btn.setAttribute("aria-pressed", String(!c.state.playing));
    btn.setAttribute("aria-label", c.state.playing ? "Pause blinking" : "Play blinking");
  }

  function renderVote(c) {
    const v = store.votes[c.item.id];
    c.el.querySelectorAll(".vote-btn").forEach((b) => {
      b.setAttribute("aria-pressed", String(!!v && v.vote === b.dataset.vote));
    });
    c.el.classList.toggle("voted", !!v);
    const badge = c.el.querySelector(".stamp-badge");
    if (v) {
      badge.hidden = false;
      badge.className = `stamp-badge ${v.vote}`;
      badge.textContent = STAMP_LABELS[v.vote];
    } else {
      badge.hidden = true;
    }
  }

  function renderNickname(c) {
    const nick = store.nicknames[c.item.id];
    const h = c.el.querySelector(".nickname-display");
    h.textContent = "";
    if (nick) {
      const lbl = document.createElement("span");
      lbl.className = "nick-label";
      lbl.textContent = "Explorer nickname";
      h.append(lbl, document.createTextNode(`"${nick}"`));
    } else {
      h.textContent = c.item.object_type;
    }
    c.el.querySelector(".object-type").hidden = !nick;
    c.el.querySelector(".nickname-edit").textContent = nick ? "Change nickname" : "Give it a nickname";
  }

  function preload(src) {
    const im = new Image();
    im.decoding = "async";
    im.src = src;
    return im;
  }

  function buildCard(item) {
    const el = $("#cardTemplate").content.firstElementChild.cloneNode(true);
    el.dataset.rarity = item.rarity;
    el.dataset.id = item.id;
    const c = {
      item,
      el,
      img: el.querySelector(".stamp-new"),
      label: el.querySelector(".panel[data-mode='new'] .frame-label"),
      state: { showNew: true, playing: !reduceMotion, diff: false, visible: false },
      images: { new: preload(item.img_new), old: preload(item.img_old), diff: preload(item.img_diff) },
    };
    el.querySelector(".stamp-old").dataset.src = item.img_old;
    el.querySelector(".stamp-old").src = item.img_old;
    el.querySelector(".stamp-old").alt = "OLD picture of the same patch of sky";
    el.querySelector(".stamp-new").dataset.src = item.img_new;
    el.querySelector(".stamp-new").src = item.img_new;
    el.querySelector(".stamp-new").alt = `NEW picture of ${item.object_type} ${item.id}`;
    el.querySelector(".stamp-diff").dataset.src = item.img_diff;
    el.querySelector(".stamp-diff").src = item.img_diff;
    el.querySelector(".stamp-diff").alt = "What changed: NEW minus OLD";
    paintStamps(c);

    el.querySelector(".rarity").textContent = item.rarity;
    const match = el.querySelector(".match");
    match.innerHTML = "";
    const b = document.createElement("b");
    b.textContent = `${item.confidence_pct}%`;
    match.append(document.createTextNode("Robot Certainty "), b);
    el.querySelector(".hypothesis").textContent = item.class_label || item.object_type;
    el.querySelector(".object-type").textContent = item.object_type;
    const badge = el.querySelector(".discovery-badge");
    badge.hidden = !item.is_truly_new_candidate;
    el.classList.toggle("truly-new", !!item.is_truly_new_candidate);
    el.querySelector(".protocol-open").classList.toggle("hot", !!item.is_truly_new_candidate);
    badge.addEventListener("click", () => openProtocol(c));
    el.querySelector(".object-id").textContent = `Object ${item.id}`;
    el.querySelector(".summary").textContent = item.kid_summary;
    const obs = item.observed_at || {};
    el.querySelector(".observed").textContent = obs.utc_iso ? `${fmtLocal(obs.utc_iso)} (your time)` : "Unknown";
    el.querySelector(".coords").textContent = `RA ${sexagesimal(item.ra, true)}, Dec ${sexagesimal(item.dec, false)}`;
    el.querySelector(".band").textContent = item.filter_band || "Unknown";
    el.querySelector(".raw").textContent = item.raw_class;
    el.querySelector(".candid").textContent = item.candid || "-";
    const link = el.querySelector(".explorer");
    link.href = item.explorer_url;

    c.img.addEventListener("error", () => { el.querySelector(".img-fallback").hidden = false; });
    c.img.addEventListener("load", () => { el.querySelector(".img-fallback").hidden = true; });

    el.querySelector(".play").addEventListener("click", () => {
      c.state.playing = !c.state.playing;
      if (c.state.playing) c.state.diff = false;
      updatePlayBtn(c);
      setFrame(c);
    });
    el.querySelector(".flip").addEventListener("click", () => {
      showMode(c, c.state.showNew && !c.state.diff ? "old" : "new");
      sound.play("flip");
    });
    el.querySelector(".viewer-controls .diff").addEventListener("click", () => {
      showMode(c, c.state.diff ? "new" : "diff");
    });
    el.querySelectorAll(".mode-toggle [data-mode]").forEach((btn) => {
      btn.addEventListener("click", () => showMode(c, btn.dataset.mode));
    });
    el.querySelector(".smooth").addEventListener("click", () => setPixelMode(c, false));
    el.querySelector(".raw-pixels").addEventListener("click", () => setPixelMode(c, true));
    bindSwipe(c);
    watchWiderSky(c);
    el.querySelector(".target").addEventListener("click", (e) => {
      const on = e.currentTarget.getAttribute("aria-pressed") !== "true";
      e.currentTarget.setAttribute("aria-pressed", String(on));
      el.classList.toggle("no-reticle", !on);
    });

    el.querySelectorAll(".vote-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const vote = btn.dataset.vote;
        const prev = store.votes[item.id];
        if (prev && prev.vote === vote) {
          delete store.votes[item.id];
          toast("Vote cleared");
        } else {
          store.votes[item.id] = {
            vote,
            at: new Date().toISOString(),
            object_type: item.object_type,
            raw_class: item.raw_class,
            rarity: item.rarity,
            confidence_pct: item.confidence_pct,
            ra: item.ra,
            dec: item.dec,
            observed_at_utc: obs.utc_iso || null,
            explorer_url: item.explorer_url,
          };
          sound.play(vote);
          toast(vote === "real" ? "Nice spotting, detective!" : vote === "glitch" ? "Good eye - glitches fool computers too!" : "Saved. Real scientists aren't always sure either!");
        }
        saveStore();
        renderVote(c);
        renderPassport();
        renderFilters();
        if (activeFilter !== "all") applyFilter();
      });
    });

    const form = el.querySelector(".nickname-form");
    const input = form.querySelector("input");
    el.querySelector(".nickname-edit").addEventListener("click", () => {
      form.hidden = !form.hidden;
      if (!form.hidden) {
        input.value = store.nicknames[item.id] || "";
        input.focus();
      }
    });
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const v = input.value.trim().slice(0, 28);
      if (v) store.nicknames[item.id] = v; else delete store.nicknames[item.id];
      saveStore();
      form.hidden = true;
      renderNickname(c);
      if (v) toast(`Nickname saved: "${v}"`);
    });
    form.querySelector(".nickname-clear").addEventListener("click", () => {
      delete store.nicknames[item.id];
      saveStore();
      input.value = "";
      form.hidden = true;
      renderNickname(c);
    });

    el.querySelector(".share").addEventListener("click", (e) => shareCard(c, e.currentTarget));
    el.querySelector(".protocol-open").addEventListener("click", () => openProtocol(c));

    updatePlayBtn(c);
    setFrame(c);
    renderVote(c);
    renderNickname(c);
    cards.set(item.id, c);
    return el;
  }

  // One shared timer blinks every visible, playing card.
  function startBlinker() {
    const io = "IntersectionObserver" in window
      ? new IntersectionObserver((entries) => {
          entries.forEach((en) => {
            const c = cards.get(en.target.dataset.id);
            if (c) c.state.visible = en.isIntersecting;
          });
        }, { rootMargin: "100px" })
      : null;
    cards.forEach((c) => (io ? io.observe(c.el) : (c.state.visible = true)));
    setInterval(() => {
      if (document.hidden) return;
      cards.forEach((c) => {
        if (c.state.playing && c.state.visible && !c.state.diff && !c.el.hidden) {
          c.state.showNew = !c.state.showNew;
          setFrame(c);
        }
      });
    }, BLINK_MS);
  }

  // ---------- Filters ----------
  function filterDefs() {
    const items = data ? data.items : [];
    const defs = [
      { id: "all", label: "All", test: () => true },
      { id: "unchecked", label: "Unchecked", test: (i) => !store.votes[i.id] },
      { id: "finds", label: "My Finds", test: (i) => store.votes[i.id]?.vote === "real" },
      { id: "ultra", label: "Ultra-Rare", test: (i) => i.rarity === "Ultra-Rare" },
    ];
    const types = [...new Set(items.map((i) => i.object_type))];
    if (types.length > 1) {
      types.forEach((t) => defs.push({
        id: `type:${t}`,
        label: t.replace(/ Candidate$/, " Candidates"),
        test: (i) => i.object_type === t,
      }));
    }
    return defs;
  }

  function renderFilters() {
    const nav = $("#filters");
    nav.textContent = "";
    const items = data ? data.items : [];
    filterDefs().forEach((f) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "pill";
      btn.setAttribute("aria-pressed", String(f.id === activeFilter));
      btn.append(document.createTextNode(f.label));
      const count = document.createElement("span");
      count.className = "count";
      count.textContent = items.filter(f.test).length;
      btn.append(count);
      btn.addEventListener("click", () => {
        activeFilter = f.id;
        renderFilters();
        applyFilter();
      });
      nav.append(btn);
    });
  }

  function applyFilter() {
    const f = filterDefs().find((d) => d.id === activeFilter) || filterDefs()[0];
    let shown = 0;
    cards.forEach((c) => {
      const ok = f.test(c.item);
      c.el.hidden = !ok;
      if (ok) shown++;
    });
    const box = $("#stateBox");
    if (shown === 0 && data && data.items.length) {
      box.hidden = false;
      box.textContent = "";
      const h = document.createElement("h2");
      const p = document.createElement("p");
      if (activeFilter === "unchecked") { h.textContent = "All mysteries checked!"; p.textContent = "Amazing work, detective. The telescope sends new pictures every few hours - come back soon."; }
      else if (activeFilter === "finds") { h.textContent = "No finds yet"; p.textContent = "Tap \"Real Space Event!\" on a card when you spot something real."; }
      else { h.textContent = "Nothing here right now"; p.textContent = "Try another filter - new pictures arrive every few hours."; }
      box.append(h, p);
    } else if (data && data.items.length) {
      box.hidden = true;
    }
  }

  // ---------- Shareable trading card ----------
  function seeded(seedStr) {
    let h = 2166136261;
    for (const ch of seedStr) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
    return () => {
      h = Math.imul(h ^ (h >>> 15), 2246822507);
      h = Math.imul(h ^ (h >>> 13), 3266489909);
      return ((h ^= h >>> 16) >>> 0) / 4294967296;
    };
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function fitText(ctx, text, maxW, size, weight) {
    let s = size;
    do {
      ctx.font = `${weight} ${s}px ${getComputedStyle(document.body).fontFamily}`;
      s -= 2;
    } while (ctx.measureText(text).width > maxW && s > 18);
  }

  function drawStamp(ctx, im, x, y, size, label, color, reticle) {
    ctx.save();
    roundRect(ctx, x, y, size, size, 22);
    ctx.fillStyle = "#000";
    ctx.fill();
    ctx.clip();
    if (im.complete && im.naturalWidth) {
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(im, x, y, size, size);
    } else {
      ctx.fillStyle = "#1a2150";
      ctx.fillRect(x, y, size, size);
    }
    if (reticle) {
      const cx = x + size / 2, cy = y + size / 2, r = size * 0.13;
      ctx.strokeStyle = "rgba(120,255,200,0.9)";
      ctx.lineWidth = Math.max(3, size / 120);
      ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.stroke();
      [[0, -1], [0, 1], [-1, 0], [1, 0]].forEach(([dx, dy]) => {
        ctx.beginPath();
        ctx.moveTo(cx + dx * (r + size * 0.04), cy + dy * (r + size * 0.04));
        ctx.lineTo(cx + dx * (r + size * 0.17), cy + dy * (r + size * 0.17));
        ctx.stroke();
      });
    }
    ctx.restore();
    ctx.save();
    ctx.font = `900 ${Math.round(size * 0.075)}px ${getComputedStyle(document.body).fontFamily}`;
    const tw = ctx.measureText(label).width;
    const ph = size * 0.12;
    roundRect(ctx, x + 14, y + 14, tw + 30, ph, ph / 2);
    ctx.fillStyle = "rgba(0,0,0,0.65)";
    ctx.fill();
    ctx.strokeStyle = color;
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.textBaseline = "middle";
    ctx.fillText(label, x + 29, y + 14 + ph / 2 + 1);
    ctx.restore();
  }

  function renderCardCanvas(c) {
    const { item } = c;
    const W = 1080, H = 1350, M = 56;
    const cv = document.createElement("canvas");
    cv.width = W;
    cv.height = H;
    const ctx = cv.getContext("2d");
    const font = getComputedStyle(document.body).fontFamily;
    const colors = RARITY_COLORS[item.rarity] || RARITY_COLORS.Common;

    const bg = ctx.createLinearGradient(0, 0, W, H);
    bg.addColorStop(0, "#1b1450");
    bg.addColorStop(0.5, "#0b1030");
    bg.addColorStop(1, "#06142e");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);
    const rnd = seeded(item.id);
    for (let i = 0; i < 160; i++) {
      ctx.globalAlpha = 0.25 + rnd() * 0.6;
      ctx.fillStyle = rnd() > 0.85 ? "#ffe9a8" : "#ffffff";
      ctx.beginPath();
      ctx.arc(rnd() * W, rnd() * H, rnd() * 1.8 + 0.3, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    const border = ctx.createLinearGradient(0, 0, W, H);
    colors.forEach((col, i) => border.addColorStop(i / (colors.length - 1), col));
    ctx.lineWidth = 14;
    ctx.strokeStyle = border;
    roundRect(ctx, 16, 16, W - 32, H - 32, 44);
    ctx.stroke();

    ctx.textBaseline = "alphabetic";
    ctx.fillStyle = "#ffd34d";
    ctx.font = `900 34px ${font}`;
    ctx.fillText("COSMIC DETECTIVE", M, 104);
    ctx.fillStyle = "#a7b0d8";
    ctx.font = `600 24px ${font}`;
    ctx.fillText("Real telescope alert · Trading Card", M, 140);

    ctx.font = `900 28px ${font}`;
    const rtext = item.rarity.toUpperCase();
    const rw = ctx.measureText(rtext).width + 44;
    roundRect(ctx, W - M - rw, 70, rw, 56, 28);
    ctx.fillStyle = border;
    ctx.fill();
    ctx.fillStyle = item.rarity === "Common" ? "#0b0f26" : "#1d0820";
    ctx.fillText(rtext, W - M - rw + 22, 108);
    ctx.fillStyle = "#eef1ff";
    ctx.font = `700 24px ${font}`;
    const mt = `${item.confidence_pct}% robot certainty`;
    ctx.fillText(mt, W - M - ctx.measureText(mt).width, 160);

    const nick = store.nicknames[item.id];
    ctx.fillStyle = "#ffffff";
    fitText(ctx, nick ? `"${nick}"` : item.object_type, W - 2 * M, 62, 900);
    ctx.fillText(nick ? `"${nick}"` : item.object_type, M, 236);
    ctx.font = `700 26px ${font}`;
    ctx.fillStyle = nick ? "#ff8fc4" : "#a7b0d8";
    ctx.fillText(nick ? `Explorer nickname · ${item.object_type}` : `Object ${item.id}`, M, 276);

    // Leave room below the stamps for up to 5 detail lines plus the footer.
    const big = 540, small = 260, gap = 20, top = 300;
    drawStamp(ctx, c.images.new, M, top, big, "NEW", "#ffb066", true);
    drawStamp(ctx, c.images.old, M + big + gap, top, small, "OLD", "#9fb0ff", false);
    drawStamp(ctx, c.images.diff, M + big + gap, top + small + gap, small, "CHANGED", "#ffd34d", false);

    let y = top + big + 58;
    const obs = item.observed_at || {};
    const lines = [
      ["Spotted", obs.utc_iso ? `${new Date(obs.utc_iso).toLocaleDateString(undefined, { month: "long", day: "numeric", year: "numeric" })} (UTC ${obs.utc_iso.slice(11, 16)})` : "Unknown"],
      ["Sky position", coordsShort(item)],
      ["Telescope", "Vera C. Rubin Observatory (LSST)"],
    ];
    const v = store.votes[item.id];
    if (v) lines.push(["My verdict", VOTE_LABELS[v.vote]]);
    if (nick) lines.push(["Object ID", item.id]);
    lines.forEach(([k, val]) => {
      ctx.font = `700 26px ${font}`;
      ctx.fillStyle = "#a7b0d8";
      ctx.fillText(k.toUpperCase(), M, y);
      ctx.fillStyle = "#eef1ff";
      fitText(ctx, val, W - 2 * M - 250, 32, 800);
      ctx.fillText(val, M + 250, y);
      y += 52;
    });

    ctx.strokeStyle = "rgba(255,255,255,0.15)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(M, H - 150);
    ctx.lineTo(W - M, H - 150);
    ctx.stroke();
    ctx.fillStyle = "#ffd34d";
    ctx.font = `900 34px ${font}`;
    ctx.fillText("Spotted with Cosmic Detective", M, H - 100);
    ctx.fillStyle = "#a7b0d8";
    ctx.font = `600 22px ${font}`;
    ctx.fillText(`${SITE_LABEL} · Data: Rubin Observatory/LSST via ALeRCE`, M, H - 62);
    ctx.font = `600 19px ${font}`;
    ctx.fillText("Automated candidate alert - not an officially confirmed discovery.", M, H - 34);
    return cv;
  }

  function dataUrlToBlob(url) {
    const [head, b64] = url.split(",");
    const mime = head.match(/:(.*?);/)[1];
    const bin = atob(b64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: mime });
  }

  function downloadBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  // Built synchronously so navigator.share() runs inside the tap (iOS Safari requires it).
  function shareCard(c, btn) {
    let blob;
    try {
      blob = dataUrlToBlob(renderCardCanvas(c).toDataURL("image/png"));
    } catch (err) {
      console.error(err);
      toast("Couldn't make the card on this device");
      return;
    }
    const nick = store.nicknames[c.item.id];
    const safe = (nick || c.item.object_type).replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase();
    const name = `cosmic-detective-${safe || "card"}-${c.item.id.slice(-6)}.png`;
    const file = typeof File === "function" ? new File([blob], name, { type: "image/png" }) : null;
    sound.play("share");
    if (file && navigator.canShare && navigator.canShare({ files: [file] })) {
      btn.disabled = true;
      navigator.share({
        files: [file],
        title: "Cosmic Detective card",
        text: `I checked a real ${c.item.object_type.toLowerCase()} alert from the Rubin Observatory with Cosmic Detective!`,
      }).catch((err) => {
        if (err && err.name !== "AbortError") downloadBlob(blob, name);
      }).finally(() => { btn.disabled = false; });
    } else {
      downloadBlob(blob, name);
      toast("Card saved to your downloads!");
    }
  }

  // ---------- Export log ----------
  function exportLog() {
    const s = stats();
    const doc = {
      app: "Cosmic Detective",
      exported_at_utc: new Date().toISOString(),
      explorer_rank: RANKS[rankFor(s.checked)].name,
      stats: { mysteries_checked: s.checked, real_events_spotted: s.real, glitches_flagged: s.glitch },
      data_source: data ? { broker: data.source_broker, survey: data.source_survey, batch_updated_at_utc: data.updated_at_utc } : null,
      note: "Votes and nicknames are personal practice notes saved on this device. Nicknames are not official names.",
      classifications: Object.entries(store.votes).map(([id, v]) => ({ id, nickname: store.nicknames[id] || null, ...v })),
      nicknames: store.nicknames,
    };
    const blob = new Blob([JSON.stringify(doc, null, 2)], { type: "application/json" });
    downloadBlob(blob, `cosmic-detective-log-${new Date().toISOString().slice(0, 10)}.json`);
    toast("Explorer log downloaded");
  }

  // ---------- Status & states ----------
  function setScanStatus(text, cls) {
    const box = $(".scan-status");
    box.classList.remove("stale", "error");
    if (cls) box.classList.add(cls);
    $("#scanStatus").textContent = text;
  }

  function showLoading() {
    const main = $("#cards");
    main.textContent = "";
    for (let i = 0; i < 3; i++) {
      const sk = document.createElement("div");
      sk.className = "skeleton";
      main.append(sk);
    }
  }

  function showNoData(reason) {
    $("#cards").textContent = "";
    const box = $("#stateBox");
    box.hidden = false;
    box.textContent = "";
    const h = document.createElement("h2");
    h.textContent = "The telescope hasn't reported in yet";
    const p = document.createElement("p");
    p.textContent = reason;
    const p2 = document.createElement("p");
    p2.textContent = "Grown-up who runs this site? Start the first scan on GitHub:";
    const ol = document.createElement("ol");
    ["Open the repository on GitHub.com", "Tap the Actions tab", "Choose \"Update discoveries\"", "Tap \"Run workflow\" and wait about a minute, then refresh"].forEach((t) => {
      const li = document.createElement("li");
      li.textContent = t;
      ol.append(li);
    });
    box.append(h, p, p2, ol);
    setScanStatus("No telescope scan yet", "error");
  }

  async function load() {
    showLoading();
    let json;
    try {
      let lastErr = null;
    for (const url of DATA_URLS) {
      try {
        const res = await fetch(url, { cache: "no-store" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        json = await res.json();
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (!json) {
      console.warn("alert snapshot not available:", lastErr);
      showNoData("We couldn't find any telescope pictures. The latest sky snapshot is missing or unreadable.");
      return;
    }
    if (!json || !Array.isArray(json.items) || json.items.length === 0) {
      showNoData("The last scan didn't find any clear pictures to check.");
      return;
    }
    data = json;
    const checked = data.last_checked_utc || data.updated_at_utc;
    const ageH = (Date.now() - new Date(checked).getTime()) / 3.6e6;
    const hours = Math.max(0, Math.round(ageH));
    const fresh = hours < 1 ? "less than an hour ago" : `${hours} hour${hours === 1 ? "" : "s"} ago`;
    setScanStatus(
      `Fresh from Chile: ${fresh} · ${data.items.length} mysteries`,
      ageH > 24 ? "stale" : null,
    );
    $("#credit").textContent = `Images: ${data.source_survey} alerts via the ${data.source_broker.split(" (")[0]} broker. Updated ${data.updated_at_human || data.updated_at_utc}.`;
    const main = $("#cards");
    main.textContent = "";
    data.items.forEach((item) => main.append(buildCard(item)));
    renderFilters();
    applyFilter();
    startBlinker();
    renderWall();
    } catch (err) {
      console.warn("alert snapshot not available:", err);
      showNoData("We couldn't find any telescope pictures. The latest sky snapshot is missing or unreadable.");
    }
  }

  // ---------- Discovery Protocol ----------
  let protocolCard = null;

  function protocolState(oid) {
    if (!store.protocol[oid]) store.protocol[oid] = { step1: false, step2: false, step3: false, step4: false, nights: null };
    return store.protocol[oid];
  }

  function tnsPillText(item) {
    if (item.tns_status === "known") return `Already known: ${item.tns_name || "listed on TNS"}`;
    if (item.tns_status === "no_match") return "No TNS match yet!";
    return "Needs quick manual check";
  }

  function reportText(item) {
    const nick = store.nicknames[item.id];
    const lines = [
      "Cosmic Detective case file (practice notes, not an official TNS submission)",
      `Object ID: ${item.oid || item.id}`,
      `Suggested kid nickname: ${nick || "(none yet)"}`,
      `What it might be: ${item.class_label || item.object_type}`,
      `RA: ${item.ra} (${item.ra_sexagesimal || ""})`,
      `Dec: ${item.dec} (${item.dec_sexagesimal || ""})`,
      `Discovery date UTC: ${item.first_seen_utc || (item.observed_at && item.observed_at.utc_iso) || "unknown"}`,
      `Number of detections: ${item.ndet ?? "unknown"}`,
      `Magnitude: ${item.mag_latest ?? "unknown"}`,
      `Robot certainty: ${item.confidence_pct}%`,
      `TNS status: ${item.tns_status}${item.tns_name ? " · " + item.tns_name : ""}`,
      `ALeRCE: ${item.alerce_url || item.explorer_url}`,
      `TNS check: ${item.tns_search_url || ""}`,
      "Only a grown-up with a TNS account should submit an official report, and only for a clean new transient.",
    ];
    return lines.join("\n");
  }

  function renderProtocol() {
    if (!protocolCard) return;
    const item = protocolCard.item;
    const st = protocolState(item.id);
    $("#protocolFor").textContent = `${item.class_label || item.object_type} · Object ${item.id}`;
    $("#step1").checked = !!st.step1;
    $("#step2").checked = !!st.step2;
    $("#step3").checked = !!st.step3;
    $("#step4").checked = !!st.step4;
    $("#tnsPill").textContent = tnsPillText(item);
    $("#tnsPill").dataset.status = item.tns_status || "unchecked";
    $("#ndetPill").textContent = `${item.ndet ?? 0} detection${item.ndet === 1 ? "" : "s"} logged`;
    $("#tnsCheck").href = item.tns_search_url || "#";
    $("#alerceCurve").href = item.alerce_url || item.explorer_url;
    document.querySelectorAll("#protocolDialog [data-nights]").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(st.nights === btn.dataset.nights));
    });
  }

  function openProtocol(card) {
    protocolCard = card;
    renderProtocol();
    const dlg = $("#protocolDialog");
    if (typeof dlg.showModal === "function") dlg.showModal();
    else dlg.setAttribute("open", "");
  }

  function markStep(name) {
    if (!protocolCard) return;
    const st = protocolState(protocolCard.item.id);
    st[name] = true;
    if (name === "step4") saveToWall(protocolCard);
    saveStore();
    renderProtocol();
  }

  function cycleProtocolView() {
    if (!protocolCard) return;
    const c = protocolCard;
    c.state.playing = false;
    if (c.state.diff) {
      c.state.diff = false;
      c.state.showNew = false;
    } else if (c.state.showNew) {
      c.state.diff = true;
    } else {
      c.state.showNew = true;
    }
    c.el.querySelector(".diff").setAttribute("aria-pressed", String(c.state.diff));
    updatePlayBtn(c);
    setFrame(c);
    markStep("step1");
  }

  // ---------- Wire up ----------
  function initChrome() {
    const st = $("#soundToggle");
    const syncSound = () => {
      st.setAttribute("aria-pressed", String(store.sound));
      st.setAttribute("aria-label", store.sound ? "Sound effects on" : "Sound effects off");
    };
    syncSound();
    st.addEventListener("click", () => {
      store.sound = !store.sound;
      saveStore();
      syncSound();
      if (store.sound) sound.play("on");
      toast(store.sound ? "Sound effects on" : "Sound effects off");
    });
    // Browsers only allow audio after a tap, so unlock on the first one if sound was left on.
    document.addEventListener("pointerdown", () => { if (store.sound) sound.ensure(); }, { once: true });

    const dlg = $("#infoDialog");
    const open = () => (typeof dlg.showModal === "function" ? dlg.showModal() : dlg.setAttribute("open", ""));
    $("#infoOpen").addEventListener("click", open);
    $("#infoOpen2").addEventListener("click", open);
    dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); });
    $("#exportLog").addEventListener("click", exportLog);

    const protocol = $("#protocolDialog");
    protocol.addEventListener("click", (e) => { if (e.target === protocol) protocol.close(); });
    ["step1", "step2", "step3", "step4"].forEach((id) => {
      $("#" + id).addEventListener("change", (e) => {
        if (!protocolCard) return;
        protocolState(protocolCard.item.id)[id] = e.currentTarget.checked;
        if (id === "step4" && e.currentTarget.checked) markStep("step4");
        else saveStore();
      });
    });
    $("#protocolBlink").addEventListener("click", cycleProtocolView);
    $("#tnsCheck").addEventListener("click", () => markStep("step2"));
    $("#alerceCurve").addEventListener("click", () => markStep("step3"));
    protocol.querySelectorAll("[data-nights]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (!protocolCard) return;
        const st = protocolState(protocolCard.item.id);
        st.nights = btn.dataset.nights;
        if (btn.dataset.nights === "yes") st.step3 = true;
        saveStore();
        renderProtocol();
      });
    });
    $("#saveWall").addEventListener("click", () => {
      if (!protocolCard) return;
      saveToWall(protocolCard);
      markStep("step4");
      toast("Saved to My Discovery Wall");
    });
    $("#copyReport").addEventListener("click", async () => {
      if (!protocolCard) return;
      const text = reportText(protocolCard.item);
      try {
        await navigator.clipboard.writeText(text);
        toast("Copied!");
      } catch {
        toast("Couldn't copy on this device");
      }
      markStep("step4");
    });
  }

  initChrome();
  renderPassport();
  load();
})();
