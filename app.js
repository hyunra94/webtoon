// 웹툰 보관함 화면. 그림과 목록은 전부 apk-hub Worker(webtoon.js)에 있고, 여기에는 화면만 있어요.
const API = location.hostname === "localhost" ? "http://localhost:8787" : "https://apk-hub.hyunra94.workers.dev";
const TOKEN_KEY = "apkhub_token"; // 앱 보관함과 같은 로그인
const SET_KEY = "webtoon_reader";
const FREE_BYTES = 10 * 1024 ** 3;
const MAX_W = 1600;     // 이보다 넓은 그림은 줄여요
const SLICE_H = 6000;   // 이보다 긴 그림은 나눠 올리고 뷰어에서 이어 붙여요

const $ = (id) => document.getElementById(id);
const view = $("view");
const db = { works: [], progress: {}, crop: null, sig: "", at: 0 };
let settings = { dark: false, gap: false };
try { Object.assign(settings, JSON.parse(localStorage.getItem(SET_KEY) || "{}")); } catch {}

function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") n.className = v;
    else if (k === "value") n.value = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? "" : v);
  }
  n.append(...kids.flat().filter((c) => c != null && c !== false));
  return n;
}
const fmtDate = (iso) => { const d = new Date(iso); return `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, "0")}.${String(d.getDate()).padStart(2, "0")}`; };
const fmtSize = (b) => (b >= 1024 ** 3 ? (b / 1024 ** 3).toFixed(2) + "GB" : b >= 1048576 ? (b / 1048576).toFixed(b < 10485760 ? 1 : 0) + "MB" : Math.ceil(b / 1024) + "KB");
const src = (p) => `${API}/w/${p.k}?${db.sig}`;
const natural = new Intl.Collator("ko", { numeric: true, sensitivity: "base" }).compare;
let toastTimer;
function toast(msg) {
  $("toast").textContent = msg; $("toast").hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => ($("toast").hidden = true), 3500);
}

// ── 서버 ──────────────────────────────────────────
class LoggedOut extends Error {}
async function api(path, opts = {}) {
  const res = await fetch(API + path, { cache: "no-store", ...opts, headers: { Authorization: "Bearer " + localStorage.getItem(TOKEN_KEY), ...opts.headers } });
  if (res.status === 401) { localStorage.removeItem(TOKEN_KEY); showLogin("다시 로그인해 주세요."); throw new LoggedOut("로그인이 필요해요."); }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body.error || "서버에 연결하지 못했어요."), { status: res.status });
  return body;
}
const post = (path, body, extra) => api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), ...extra });
async function op(name, args) {
  const r = await post("/api/webtoon/op", { op: name, ...args });
  db.works = r.works;
  return r.id;
}
async function refresh() {
  Object.assign(db, await api("/api/webtoon"), { at: Date.now() });
}

// ── 그림 준비 + 올리기 ─────────────────────────────
const isImage = (f) => /^image\/(webp|jpeg|png|gif|avif|bmp)$/.test(f.type) || (!f.type && /\.(webp|jpe?g|png|gif)$/i.test(f.name));
const toBlob = (c, type, q) => new Promise((r) => c.toBlob(r, type, q));
async function encode(canvas) {
  let b = await toBlob(canvas, "image/webp", 0.9);
  if (!b || b.type !== "image/webp") b = await toBlob(canvas, "image/jpeg", 0.92); // 아이폰 사파리는 webp 저장을 못 해요
  if (!b) throw new Error("그림을 바꾸지 못했어요.");
  return b;
}
function draw(bmp, sy, sh, w, h, sx = 0, sw = bmp.width) {
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const g = c.getContext("2d");
  g.fillStyle = "#fff"; g.fillRect(0, 0, w, h); // 투명한 곳은 흰색으로
  g.imageSmoothingQuality = "high";
  g.drawImage(bmp, sx, sy, sw, sh, 0, 0, w, h);
  return c;
}
// 시계 방향으로 90도씩 rot 번 돌린 그림
function rotated(bmp, rot, maxW = MAX_W, maxH = Infinity) {
  const side = rot % 2, w = side ? bmp.height : bmp.width, h = side ? bmp.width : bmp.height, s = Math.min(1, maxW / w, maxH / h);
  const c = document.createElement("canvas");
  c.width = Math.round(w * s); c.height = Math.max(1, Math.round(h * s));
  const g = c.getContext("2d");
  g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height);
  g.imageSmoothingQuality = "high";
  g.translate(c.width / 2, c.height / 2); g.rotate((rot * Math.PI) / 2);
  const dw = side ? c.height : c.width, dh = side ? c.width : c.height;
  g.drawImage(bmp, -dw / 2, -dh / 2, dw, dh);
  return c;
}
// 올릴 것: 파일, 또는 {file, rot, crop}, 또는 이미 올라간 그림을 고칠 때 {page, rot, crop}
// crop {t, r, b, l}: 돌린 뒤 네 가장자리에서 잘라낼 길이. 그림 너비를 1로 본 값이라 해상도가 달라도 같은 자리가 잘려요.
function kept(pic, crop) {
  const [t, r, b, l] = ["t", "r", "b", "l"].map((k) => Math.round((crop?.[k] || 0) * pic.width));
  return { x: l, y: t, w: pic.width - l - r, h: pic.height - t - b };
}
async function prepare(source) {
  const { rot = 0, page, crop } = source;
  let file = source instanceof File ? source : source.file, bmp;
  if (!file) {
    // 화면에 보이던 그림은 다른 방식으로 저장돼 있어서 새로 받아요
    const res = await fetch(src(page), { cache: "reload" });
    if (!res.ok) throw new Error("올라가 있는 그림을 불러오지 못했어요.");
    file = await res.blob();
  }
  try { bmp = await createImageBitmap(file); } catch { throw new Error(`'${file.name || "그림"}'을 열 수 없어요.`); }
  if (rot) { const c = rotated(bmp, rot); bmp.close(); bmp = c; }
  try {
    if (!rot && !crop && file.type === "image/gif") return [{ blob: file, w: bmp.width, h: bmp.height }]; // 움직이는 그림은 그대로
    const { x, y, w, h } = kept(bmp, crop), scale = Math.min(1, MAX_W / w);
    if (w < 1 || h < 1) throw new Error("잘라낼 범위가 그림보다 커요. 자르기를 다시 정해 주세요.");
    const W = Math.max(1, Math.round(w * scale)), H = Math.max(1, Math.round(h * scale));
    const n = Math.ceil(H / SLICE_H), out = [];
    for (let i = 0; i < n; i++) {
      const y0 = Math.round((H * i) / n), y1 = Math.round((H * (i + 1)) / n);
      const blob = await encode(draw(bmp, y + (y0 * h) / H, ((y1 - y0) * h) / H, W, y1 - y0, x, w));
      out.push({ blob, w: W, h: y1 - y0, ...(i ? { c: 1 } : {}) });
    }
    // 줄이거나 나눌 필요가 없고 원래 파일이 더 작으면 원본 그대로
    if (!rot && !crop && n === 1 && scale === 1 && file.size <= out[0].blob.size && /^image\/(webp|jpeg|png)$/.test(file.type)) out[0].blob = file;
    return out;
  } finally { bmp.close?.(); }
}
async function prepareCover(file) {
  let bmp;
  try { bmp = await createImageBitmap(file); } catch { throw new Error("표지 그림을 열 수 없어요."); }
  const s = Math.min(1, 720 / bmp.width), w = Math.round(bmp.width * s), h = Math.min(Math.round(bmp.height * s), Math.round(w * 2));
  const blob = await encode(draw(bmp, 0, h / s, w, h));
  bmp.close();
  return { blob, w, h };
}
async function send(part) {
  for (let i = 0; ; i++) {
    try {
      const r = await api("/api/webtoon/upload", { method: "POST", headers: { "Content-Type": part.blob.type }, body: part.blob });
      return { k: r.key, w: part.w, h: part.h, size: r.size, ...(part.c ? { c: 1 } : {}) };
    } catch (e) {
      if (i >= 2 || e instanceof LoggedOut || (e.status >= 400 && e.status < 500)) throw e;
      await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
    }
  }
}
const discard = (keys) => { if (keys.length) post("/api/webtoon/discard", { keys }).catch(() => {}); };
// 파일들을 세 장씩 올리고, 순서대로 이어진 pages 를 돌려줘요. 하나라도 실패하면 올린 것을 치워요.
async function uploadAll(files, onDone) {
  const result = new Array(files.length), sent = [];
  let next = 0, failed = null;
  const worker = async () => {
    while (next < files.length && !failed) {
      const i = next++;
      try {
        result[i] = [];
        for (const part of await prepare(files[i])) {
          const p = await send(part);
          sent.push(p.k); result[i].push(p);
        }
        onDone();
      } catch (e) { failed ||= e; }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  if (failed) { discard(sent); throw failed; }
  return result.flat();
}

let busy = false;
addEventListener("beforeunload", (e) => { if (busy) e.preventDefault(); });
async function withJob(label, total, fn) {
  busy = true;
  const bar = el("progress", { max: total }), txt = el("div");
  let done = 0;
  const show = (l) => { if (l) label = l; txt.textContent = `${label} · ${done}/${total}장`; bar.value = done; };
  show();
  $("job").replaceChildren(txt, bar); $("job").hidden = false;
  try { return await fn(() => { done++; show(); }, show); }
  finally { busy = false; $("job").hidden = true; }
}

// ── 창 ────────────────────────────────────────────
function openDialog(title, body, { save, saveLabel = "저장", remove, removeLabel, onClose }) {
  const err = el("div", { class: "err", role: "alert" });
  const saveBtn = el("button", { class: "primary" }, saveLabel);
  let locked = [];
  const lock = (on) => {
    if (on) locked = [...d.querySelectorAll("button, input, textarea, select")].filter((b) => !b.disabled);
    for (const b of locked) b.disabled = on;
  };
  const run = async (fn) => {
    err.textContent = ""; lock(true);
    let ok = false;
    try { ok = (await fn()) !== false; } catch (e) { err.textContent = e.message; }
    lock(false);
    if (ok) { d.saved = true; d.close(); route(); }
  };
  const d = el("dialog", { "aria-label": title }, el("form", { onsubmit: (e) => { e.preventDefault(); run(save); } },
    el("h2", {}, title), body, err,
    el("div", { class: "dfoot" },
      remove ? el("button", { type: "button", class: "danger", onclick: () => run(remove) }, removeLabel) : el("span", { class: "sp" }),
      el("button", { type: "button", class: "btn", onclick: () => d.close() }, "취소"), saveBtn)));
  d.addEventListener("cancel", (e) => { if (busy) e.preventDefault(); });
  d.addEventListener("close", () => { if (!d.saved) onClose?.(); d.remove(); });
  document.body.append(d);
  d.showModal();
  return d;
}
const picker = (attrs, onpick) => {
  const i = el("input", { type: "file", hidden: true, ...attrs, onchange: () => { onpick([...i.files]); i.value = ""; } });
  return i;
};
// 그림 여러 장 고르기. 폰의 사진 고르기 창에서 여러 장이 안 골라질 때를 위해 파일 앱으로 여는 버튼도 둬요.
const touch = matchMedia("(pointer: coarse)").matches;
function pickButtons(onpick) {
  const photos = picker({ accept: "image/*", multiple: true }, onpick), any = picker({ multiple: true }, onpick);
  return [el("div", { class: "acts" }, el("button", { type: "button", class: "btn", onclick: () => photos.click() }, "그림 고르기"),
    touch ? el("button", { type: "button", class: "btn", onclick: () => any.click() }, "파일에서 고르기") : null), photos, any];
}
// 폰은 고른 순서 그대로 써요. PC 파일 창은 고른 순서를 안 지켜서 이름 순서로 놓아요.
const pickedOrder = (files) => (touch ? files : files.sort((a, b) => natural(a.name, b.name)));
const PICK_HINT = touch
  ? "여러 장을 고르면 고른 순서대로 놓여요. 한 장만 골라지면 첫 그림을 길게 눌러 보세요."
  : "여러 장을 한꺼번에 고르면 파일 이름 순서로 놓여요. 여기로 끌어다 놓아도 돼요.";
// 돌리기: 미리보기만 돌려 두고, 올릴 때 실제로 돌려서 저장해요.
const canEdit = (it) => !it.pages || it.pages.length === 1; // 이미 나눠 올린 긴 그림은 빼고
const loadImg = (it) => new Promise((ok, no) => { const i = new Image(); i.onload = () => ok(i); i.onerror = no; i.src = it.url || src(it.pages[0]); });
function thumb(it, onknown) {
  if (it.crop) { // 잘린 모습 그대로
    const c = el("canvas", { role: "img", "aria-label": "자른 그림" });
    loadImg(it).then((i) => {
      const full = rotated(i, it.rot || 0, 300, 3000), k = kept(full, it.crop);
      c.width = Math.max(1, k.w); c.height = Math.max(1, k.h);
      c.getContext("2d").drawImage(full, -k.x, -k.y);
    }).catch(() => {});
    return c;
  }
  const cls = () => [it.wide && "wide", it.rot && "r" + it.rot].filter(Boolean).join(" ");
  const img = el("img", { src: it.url || src(it.pages[0]), alt: "", onload: () => {
    it.nw = img.naturalWidth; it.nh = img.naturalHeight;
    const wide = it.nw > it.nh;
    if (wide !== it.wide) { it.wide = wide; img.className = cls(); onknown(); }
  } });
  img.className = cls();
  return img;
}
const rotateBtn = (it, n, paint) => canEdit(it)
  ? el("button", { type: "button", "aria-label": `${n}번 그림 오른쪽으로 돌리기`, onclick: () => { it.rot = ((it.rot || 0) + 1) % 4; uncrop([it]); paint(); } }, "돌리기") : null;
const cropBtn = (it, n, items, paint) => canEdit(it)
  ? el("button", { type: "button", "aria-label": `${n}번 그림 가장자리 자르기`, onclick: () => cropDialog(items, it, paint) }, it.crop ? "잘림" : "자르기") : null;
// 돌리면 방향이 달라지니 자르기는 다시 정해야 해요
function uncrop(list) {
  const had = list.filter((it) => it.crop);
  for (const it of had) it.crop = null;
  if (had.length) toast("돌린 그림은 자르기를 다시 정해 주세요.");
}

// 가장자리 자르기. '이 값 저장'을 누르면 서버에 저장돼서 폰과 PC 어디서든 그 값으로 열려요.
// 저장한 값이 없으면 이 기기에서 마지막에 쓴 값으로 열어요.
const CROP_KEY = "webtoon_crop";
const SIDES = ["t", "b", "l", "r"];
async function cropDialog(items, it, paint) {
  let img;
  try { img = await loadImg(it); } catch { return toast("그림을 열 수 없어요."); }
  const side = (it.rot || 0) % 2, W = side ? img.height : img.width, H = side ? img.width : img.height;
  let last = {};
  try { last = JSON.parse(localStorage.getItem(CROP_KEY)) || {}; } catch {}
  const px = (c) => Object.fromEntries(SIDES.map((k) => [k, Math.round((c?.[k] || 0) * W)]));
  const other = { t: "b", b: "t", l: "r", r: "l" }, full = (k) => (k === "t" || k === "b" ? H : W);
  const max = (k) => full(k) - Math.min(full(k), 20); // 적어도 20px 은 남겨요
  const fits = (v) => v.t + v.b <= max("t") && v.l + v.r <= max("l");
  let v = px(it.crop || db.crop || last);
  if (!fits(v)) v = px(null);
  const set = (k, n) => (v[k] = Math.max(0, Math.min(Math.round(n) || 0, max(k) - v[other[k]])));

  const canvas = rotated(img, it.rot || 0, 1000, 12000); // 크게 봐도 흐리지 않게
  const shade = {}, input = {}, labels = [];
  for (const [k, cls, name] of [["t", "top", "위"], ["b", "bottom", "아래"], ["l", "left", "왼쪽"], ["r", "right", "오른쪽"]]) {
    shade[k] = el("div", { class: "shade " + cls });
    input[k] = el("input", { type: "number", min: 0, max: max(k), inputmode: "numeric", oninput: () => { set(k, Number(input[k].value)); show(k); } });
    labels.push(el("label", {}, name + " (px)", input[k]));
  }
  const stage = el("div", { class: "stage" }, canvas, SIDES.map((k) => shade[k])), frame = el("div", { class: "frame" }, stage);
  // 전체를 보거나, 한쪽 가장자리만 크게 봐요. 크게 볼 때는 그쪽 선만 움직여요.
  let mode = "";
  const tabs = [["", "전체"], ["t", "위"], ["b", "아래"], ["l", "왼쪽"], ["r", "오른쪽"]].map(([k, name]) =>
    [k, el("button", { type: "button", class: "btn", onclick: () => look(k) }, name)]);
  const look = (k) => {
    mode = k;
    for (const [m, b] of tabs) b.setAttribute("aria-pressed", String(m === k));
    frame.className = "frame" + (k ? " zoom" + (k === "l" || k === "r" ? " x2" : "") : "");
    if (!k) return;
    // 지금 선이 보이는 곳으로
    const w = stage.offsetWidth, h = stage.offsetHeight;
    const x = k === "l" ? v.l / W : k === "r" ? 1 - v.r / W : 0.5, y = k === "t" ? v.t / H : k === "b" ? 1 - v.b / H : 0.5;
    frame.scrollLeft = x * w - frame.clientWidth / 2; frame.scrollTop = y * h - frame.clientHeight / 2;
  };
  const same = (c) => { const p = px(c); return SIDES.every((k) => p[k] === v[k]); };
  const ratio = () => (SIDES.some((k) => v[k]) ? Object.fromEntries(SIDES.map((k) => [k, v[k] / W])) : null);
  const note = el("span", { class: "hint", role: "status" });
  const saveBtn = el("button", { type: "button", class: "btn", onclick: async () => {
    saveBtn.disabled = true; note.textContent = "저장하는 중…";
    try { db.crop = (await post("/api/webtoon/crop", { crop: ratio() })).crop; show(); }
    catch (e) { note.textContent = e.message; }
    saveBtn.disabled = false;
  } }, "이 값 저장");
  const loadBtn = el("button", { type: "button", class: "btn", onclick: () => {
    const p = px(db.crop);
    if (!fits(p)) return void (note.textContent = "이 그림에는 저장한 값이 너무 커요.");
    v = p; show();
  } }, "저장한 값 쓰기");
  const show = (typing) => {
    for (const k of SIDES) {
      shade[k].style[k === "t" || k === "b" ? "height" : "width"] = (v[k] / full(k)) * 100 + "%";
      if (typing !== k) input[k].value = String(v[k]);
    }
    const saved = same(db.crop);
    saveBtn.hidden = saved; loadBtn.hidden = saved || !db.crop;
    note.textContent = saved && db.crop ? "저장한 값이에요. 다음에도 이대로 열려요." : "";
  };
  // 누르면 가까운 선이 그 자리로 와요. 위아래로 끌면 위·아래 선이, 옆으로 끌면 왼쪽·오른쪽 선이 따라와요.
  let drag = null;
  stage.addEventListener("pointerdown", (e) => { if (drag) return; drag = { id: e.pointerId, x: e.clientX, y: e.clientY }; stage.setPointerCapture(e.pointerId); });
  stage.addEventListener("pointermove", (e) => {
    if (e.pointerId !== drag?.id) return;
    const q = stage.getBoundingClientRect(), dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.k) {
      if (Math.hypot(dx, dy) < 5) return;
      const x = ((drag.x - q.left) / q.width) * W, y = ((drag.y - q.top) / q.height) * H;
      drag.k = mode || (Math.abs(dy) >= Math.abs(dx) ? (Math.abs(y - v.t) <= Math.abs(H - v.b - y) ? "t" : "b") : (Math.abs(x - v.l) <= Math.abs(W - v.r - x) ? "l" : "r"));
      drag.from = v[drag.k];
    }
    const k = drag.k, by = k === "t" || k === "b" ? (dy / q.height) * H : (dx / q.width) * W;
    set(k, drag.from + (k === "t" || k === "l" ? by : -by)); show();
  });
  stage.addEventListener("pointerup", (e) => {
    if (e.pointerId !== drag?.id) return;
    if (!drag.k) {
      const q = stage.getBoundingClientRect(), x = ((drag.x - q.left) / q.width) * W, y = ((drag.y - q.top) / q.height) * H;
      const at = { t: y, b: H - y, l: x, r: W - x }; // 각 가장자리에서 누른 곳까지
      const k = mode || SIDES.reduce((a, b) => (Math.abs(at[b] - v[b]) < Math.abs(at[a] - v[a]) ? b : a));
      set(k, at[k]); show();
    }
    drag = null;
  });
  stage.addEventListener("pointercancel", (e) => { if (e.pointerId === drag?.id) drag = null; });
  const apply = (list) => {
    const crop = ratio();
    localStorage.setItem(CROP_KEY, JSON.stringify(crop || {}));
    let skipped = 0;
    for (const x of list) {
      const s = (x.rot || 0) % 2, w = s ? x.nh : x.nw, h = s ? x.nw : x.nh;
      if (!canEdit(x) || (crop && w && (crop.t + crop.b) * w > h - 20)) { skipped++; continue; }
      x.crop = crop;
    }
    if (skipped) toast(`${skipped}장은 짧거나 나눠 올린 그림이라 자르지 않았어요.`);
    d.close(); paint();
  };
  const d = el("dialog", { "aria-label": "가장자리 자르기", class: "crop" }, el("form", { onsubmit: (e) => { e.preventDefault(); apply(items.length > 1 ? items : [it]); } },
    el("h2", {}, "가장자리 자르기"),
    el("p", { class: "hint" }, "자를 곳을 누르거나 선을 끌어요. 어두운 곳이 잘려요."),
    el("div", { class: "looks" }, tabs.map(([, b]) => b)), frame, el("div", { class: "four" }, labels), el("div", { class: "cropsave" }, saveBtn, loadBtn, note),
    el("div", { class: "dfoot" },
      el("button", { type: "button", class: "ghost sp", onclick: () => { v = px(null); show(); } }, "안 자르기"),
      el("button", { type: "button", class: "btn", onclick: () => d.close() }, "취소"),
      items.length > 1 ? el("button", { type: "button", class: "btn", onclick: () => apply([it]) }, "이 그림만") : null,
      el("button", { class: "primary" }, items.length > 1 ? "모두 적용" : "적용"))));
  d.addEventListener("close", () => d.remove());
  document.body.append(d); show(); d.showModal(); look("");
}
// 가로로 누운 그림을 한꺼번에: 오른쪽으로 → 왼쪽으로 → 원래대로
function standAll(getItems, paint) {
  const wides = () => getItems().filter((it) => it.wide && canEdit(it));
  const b = el("button", { type: "button", class: "btn", hidden: true, onclick: () => {
    const list = wides(), next = { 0: 1, 1: 3, 3: 0, 2: 1 }[list[0].rot || 0];
    for (const it of list) it.rot = next;
    uncrop(list);
    paint();
  } });
  b.update = () => {
    const list = wides(), rot = list[0]?.rot || 0;
    b.hidden = !list.length;
    b.textContent = rot === 1 ? "반대로 세우기" : rot === 3 ? "원래대로 눕히기" : `누운 그림 ${list.length}장 세우기`;
  };
  return b;
}
const coverOf = (w) => w.cover || w.episodes[0]?.pages[0] || null;
const coverEl = (w) => { const c = coverOf(w); return c ? el("img", { class: "cover", src: src(c), alt: "", loading: "lazy" }) : el("div", { class: "cover none" }, w.title); };

function editWork(w) {
  const title = el("input", { value: w?.title, maxlength: 100, required: true, autocomplete: "off" });
  const desc = el("textarea", { value: w?.desc, maxlength: 2000 });
  const memo = el("textarea", { value: w?.memo, maxlength: 20000 });
  const status = el("select", {}, el("option", { value: "ongoing" }, "연재 중"), el("option", { value: "done" }, "완결"));
  status.value = w?.status || "ongoing";
  let file = null, url = null;
  const box = el("div"), draft = w || { title: "표지 없음", episodes: [] };
  box.append(coverEl(draft));
  const inp = picker({ accept: "image/*" }, ([f]) => {
    if (!f) return;
    file = f; if (url) URL.revokeObjectURL(url);
    box.replaceChildren(el("img", { class: "cover", src: (url = URL.createObjectURL(f)), alt: "" }));
  });
  box.style.width = "84px";
  openDialog(w ? "작품 고치기" : "새 작품", [
    el("label", {}, "제목", title),
    el("div", { class: "coverpick" }, box, el("div", {}, el("button", { type: "button", class: "btn", onclick: () => inp.click() }, "표지 고르기"), inp,
      el("p", { class: "hint" }, "안 고르면 첫 화의 첫 그림을 표지로 써요."))),
    el("label", {}, "소개", desc),
    el("label", {}, "제작 메모", el("small", {}, "캐릭터 설정, 자주 쓰는 프롬프트, 쓴 AI 도구 등"), memo),
    el("label", {}, "상태", status),
  ], {
    async save() {
      const work = { id: w?.id, title: title.value, desc: desc.value, memo: memo.value, status: status.value };
      let cover;
      if (file) cover = work.cover = await send(await prepareCover(file));
      try {
        const id = await op("work.save", { work });
        if (!w) location.hash = `#/${id}`;
      } catch (e) { if (cover) discard([cover.k]); throw e; }
    },
    remove: w && (async () => {
      if (!confirm(`'${w.title}' 작품과 ${w.episodes.length}개 회차의 그림을 모두 지울까요?\n지우면 되돌릴 수 없어요.`)) return false;
      await op("work.delete", { work: w.id });
      location.hash = "#/";
    }),
    removeLabel: "작품 삭제",
  });
}

function editEpisode(w, ep) {
  // items: 이미 올라간 그림 {page} 또는 새 파일 {file, url}. 이어지는 조각(c)은 앞 그림과 한 묶음으로 다뤄요.
  const items = [];
  for (const p of ep?.pages || []) p.c && items.length ? items.at(-1).pages.push(p) : items.push({ pages: [p] });
  const title = el("input", { value: ep?.title ?? `${w.episodes.length + 1}화`, maxlength: 100, autocomplete: "off" });
  const memo = el("textarea", { value: ep?.memo, maxlength: 20000 });
  const grid = el("div", { class: "pages" }), count = el("p", { class: "hint", role: "status" });
  const swap = (i, j) => { [items[i], items[j]] = [items[j], items[i]]; paint(); };
  // 순서 정하기: 그림을 누른 차례가 순서가 돼요. 안 누른 그림은 원래 차례대로 뒤에.
  let taps = null;
  const applyTaps = () => { if (taps) items.splice(0, items.length, ...taps, ...items.filter((it) => !taps.includes(it))); taps = null; };
  const orderBtn = el("button", { type: "button", class: "btn", onclick: () => { if (taps) applyTaps(); else taps = []; paint(); } });
  const standBtn = standAll(() => items, () => paint());
  const allCrop = el("button", { type: "button", class: "btn", onclick: () => cropDialog(items, items.find(canEdit), () => paint()) }, "가장자리 자르기");
  const paint = () => {
    standBtn.update(); if (taps) standBtn.hidden = true;
    allCrop.hidden = !!taps || !items.some(canEdit);
    orderBtn.hidden = items.length < 2;
    orderBtn.textContent = taps ? "순서 정하기 끝" : "눌러서 순서 정하기";
    if (taps) {
      count.textContent = `첫 그림부터 차례로 눌러 주세요. ${taps.length}/${items.length}`;
      return grid.replaceChildren(...items.map((it, i) => {
        const n = taps.indexOf(it) + 1;
        return el("button", { type: "button", class: n ? "pg tap on" : "pg tap", "aria-label": n ? `${n}번째로 정함` : `그림 ${i + 1}, 아직 안 정함`, onclick: () => {
          if (n) taps.splice(n - 1, 1); else taps.push(it);
          if (taps.length === items.length) applyTaps();
          paint();
        } }, thumb(it, standBtn.update), el("b", {}, n ? String(n) : ""));
      }));
    }
    grid.replaceChildren(...items.map((it, i) => el("div", { class: "pg" },
      thumb(it, standBtn.update),
      el("b", { class: "no" }, String(i + 1)),
      el("div", {}, rotateBtn(it, i + 1, paint), cropBtn(it, i + 1, items, paint)),
      el("div", {},
        el("button", { type: "button", "aria-label": `${i + 1}번 그림 앞으로`, disabled: i === 0, onclick: () => swap(i, i - 1) }, "←"),
        el("button", { type: "button", "aria-label": `${i + 1}번 그림 빼기`, onclick: () => { if (it.url) URL.revokeObjectURL(it.url); items.splice(i, 1); paint(); } }, "✕"),
        el("button", { type: "button", "aria-label": `${i + 1}번 그림 뒤로`, disabled: i === items.length - 1, onclick: () => swap(i, i + 1) }, "→")))));
    count.textContent = items.length ? `그림 ${items.length}장` : "아직 고른 그림이 없어요.";
  };
  const add = (files) => {
    const ok = pickedOrder(files.filter(isImage));
    if (ok.length < files.length) toast(`그림이 아닌 파일 ${files.length - ok.length}개는 뺐어요.`);
    for (const file of ok) items.push({ file, url: URL.createObjectURL(file) });
    paint();
  };
  const drop = el("div", { class: "drop",
    ondragover: (e) => { e.preventDefault(); drop.classList.add("over"); },
    ondragleave: () => drop.classList.remove("over"),
    ondrop: (e) => { e.preventDefault(); drop.classList.remove("over"); if (!busy) add([...e.dataTransfer.files]); } },
    pickButtons(add), el("p", { class: "hint" }, PICK_HINT));
  paint();
  const free = () => items.forEach((it) => it.url && URL.revokeObjectURL(it.url));
  openDialog(ep ? "회차 고치기" : "새 회차", [
    el("label", {}, "회차 제목", title), drop, el("div", { class: "cnt" }, count, standBtn, allCrop, orderBtn), grid,
    el("label", {}, "메모", el("small", {}, "이 화에 쓴 프롬프트나 다음 화에 이어질 내용"), memo),
  ], {
    saveLabel: ep ? "저장" : "올리기",
    onClose: free,
    async save() {
      if (!items.length) throw new Error("그림을 한 장 이상 골라 주세요.");
      applyTaps();
      // 새 그림과 돌린 그림만 올려요. 저장이 끝날 때까지 원래 그림(pages)은 그대로 둬요.
      const todo = items.filter((it) => it.file || it.rot || it.crop);
      if (todo.length) await withJob("그림 올리는 중", todo.length, async (tick) => {
        const flat = await uploadAll(todo.map((it) => (it.file ? { file: it.file, rot: it.rot, crop: it.crop } : { page: it.pages[0], rot: it.rot, crop: it.crop })), tick);
        let i = -1;
        for (const p of flat) { if (!p.c) todo[++i].up = []; todo[i].up.push(p); }
      });
      const pages = items.flatMap((it) => it.up || it.pages);
      try { await op("ep.save", { work: w.id, ep: { id: ep?.id, title: title.value, memo: memo.value, pages } }); }
      catch (e) { discard(todo.flatMap((it) => it.up.map((p) => p.k))); todo.forEach((it) => delete it.up); throw e; }
      free();
      toast(ep ? "저장했어요." : `${title.value} 올렸어요.`);
    },
    remove: ep && (async () => {
      if (!confirm(`'${ep.title}'의 그림을 모두 지울까요?\n지우면 되돌릴 수 없어요.`)) return false;
      await op("ep.delete", { work: w.id, ep: ep.id });
    }),
    removeLabel: "회차 삭제",
  });
}

// 폴더째 올리기: 그림이 든 하위 폴더 하나가 한 화. 이미 같은 제목의 화가 있으면 건너뛰어요.
function pickFolder(w, files) {
  const groups = new Map();
  for (const f of files.filter(isImage)) {
    const dir = f.webkitRelativePath.split("/").slice(0, -1);
    const key = dir.join("/");
    if (!groups.has(key)) groups.set(key, { title: dir.at(-1), key, files: [] });
    groups.get(key).files.push(f);
  }
  const have = new Set(w.episodes.map((e) => e.title));
  const all = [...groups.values()].sort((a, b) => natural(a.key, b.key));
  const list = all.filter((g) => !have.has(g.title));
  if (!all.length) return toast("이 폴더에는 그림이 없어요.");
  if (!list.length) return toast("이 폴더의 화는 이미 다 올라가 있어요.");
  for (const g of list) g.files.sort((a, b) => natural(a.name, b.name));
  const total = list.reduce((n, g) => n + g.files.length, 0);
  openDialog("폴더로 올리기", [
    el("p", {}, `${list.length}개 화, 그림 ${total}장을 올려요. 폴더 이름이 회차 제목이 돼요.`),
    all.length > list.length ? el("p", { class: "hint" }, `제목이 같은 ${all.length - list.length}개 화는 이미 있어서 건너뛰어요.`) : null,
    el("ul", { class: "eps" }, list.map((g) => el("li", {}, el("a", {}, el("div", {}, el("b", {}, g.title), el("span", {}, `${g.files.length}장`)))))),
  ].filter(Boolean), {
    saveLabel: "모두 올리기",
    save: () => uploadEpisodes(w, list),
  });
}
// 중간에 끊겨도 올라간 화는 list 에서 빠져서, 다시 누르면 남은 화부터 올려요.
const uploadEpisodes = (w, list, onEach) => withJob("올리는 중", list.reduce((n, g) => n + g.files.length, 0), async (tick, show) => {
  while (list.length) {
    const g = list[0];
    show(`${g.title} 올리는 중`);
    const pages = await uploadAll(g.files, tick);
    try { await op("ep.save", { work: w.id, ep: { title: g.title, pages } }); }
    catch (e) { discard(pages.map((p) => p.k)); throw e; }
    list.shift();
    onEach?.(g);
  }
  toast("모두 올렸어요.");
});

// 여러 화 한꺼번에: 그림을 쭉 고른 뒤 어디서 새 화가 시작하는지만 정해요. 폰에서도 돼요.
function editMany(w) {
  let items = []; // {file, url, head: 여기서 새 화 시작}
  const nums = w.episodes.map((e) => Number(e.title.match(/^(\d+)\s*화/)?.[1]) || 0);
  const start = el("input", { type: "number", min: 0, max: 9999, inputmode: "numeric", value: String(Math.max(0, ...nums) + 1), oninput: () => paint() });
  const per = el("input", { type: "number", min: 1, max: 999, inputmode: "numeric", value: "1", oninput: () => { split(); paint(); } });
  const grid = el("div", { class: "pages" }), count = el("p", { class: "hint", role: "status" });
  const split = () => { const n = Math.max(1, Math.floor(Number(per.value)) || 1); items.forEach((it, i) => (it.head = i % n === 0)); };
  const groups = () => {
    const out = [], base = Math.floor(Number(start.value)) || 0;
    items.forEach((it, i) => {
      if (it.head || !i) out.push({ title: `${base + out.length}화`, files: [], items: [] });
      out.at(-1).files.push({ file: it.file, rot: it.rot, crop: it.crop }); out.at(-1).items.push(it);
    });
    return out;
  };
  const swap = (i, j) => { for (const k of ["file", "url", "rot", "wide", "crop", "nw", "nh"]) [items[i][k], items[j][k]] = [items[j][k], items[i][k]]; paint(); };
  const standBtn = standAll(() => items, () => paint());
  const allCrop = el("button", { type: "button", class: "btn", onclick: () => cropDialog(items, items.find(canEdit), () => paint()) }, "가장자리 자르기");
  const paint = () => {
    const gs = groups();
    standBtn.update();
    allCrop.hidden = !items.length;
    count.textContent = items.length ? `그림 ${items.length}장 → ${gs.length}개 화 (${gs[0].title}${gs.length > 1 ? ` ~ ${gs.at(-1).title}` : ""})` : "아직 고른 그림이 없어요.";
    let i = -1;
    grid.replaceChildren(...gs.flatMap((g) => g.items.map((it, n) => {
      const at = ++i;
      return el("div", { class: n ? "pg" : "pg head" }, thumb(it, standBtn.update), el("div", {}, rotateBtn(it, at + 1, paint), cropBtn(it, at + 1, items, paint)),
        el("button", { type: "button", class: "split", disabled: at === 0, "aria-pressed": String(!n), onclick: () => { it.head = !!n; paint(); } }, n ? `${g.title} · ${n + 1}` : `${g.title} 시작`),
        el("div", {},
          el("button", { type: "button", "aria-label": `${at + 1}번 그림 앞으로`, disabled: at === 0, onclick: () => swap(at, at - 1) }, "←"),
          el("button", { type: "button", "aria-label": `${at + 1}번 그림 빼기`, onclick: () => { URL.revokeObjectURL(it.url); items.splice(at, 1); if (it.head && !n && g.items[1]) g.items[1].head = true; paint(); } }, "✕"),
          el("button", { type: "button", "aria-label": `${at + 1}번 그림 뒤로`, disabled: at === items.length - 1, onclick: () => swap(at, at + 1) }, "→")));
    })));
  };
  const add = (files) => {
    const ok = pickedOrder(files.filter(isImage));
    if (ok.length < files.length) toast(`그림이 아닌 파일 ${files.length - ok.length}개는 뺐어요.`);
    const n = Math.max(1, Math.floor(Number(per.value)) || 1);
    ok.forEach((file, i) => items.push({ file, url: URL.createObjectURL(file), head: i % n === 0 }));
    paint();
  };
  paint();
  openDialog("여러 화 한꺼번에 올리기", [
    el("div", { class: "drop" }, pickButtons(add), el("p", { class: "hint" }, touch ? PICK_HINT : "올릴 화의 그림을 모두 고르세요. 파일 이름 순서로 놓여요.")),
    el("div", { class: "two" }, el("label", {}, "시작 회차", start), el("label", {}, "한 화에 그림 몇 장", per)),
    el("p", { class: "hint" }, "화마다 장수가 다르면 그림 아래 회차 이름을 눌러서 새 화가 시작하는 곳을 바꿔요."), el("div", { class: "cnt" }, count, standBtn, allCrop), grid,
  ], {
    saveLabel: "모두 올리기",
    onClose: () => items.forEach((it) => URL.revokeObjectURL(it.url)),
    async save() {
      const list = groups(), have = new Set(w.episodes.map((e) => e.title));
      if (!list.length) throw new Error("그림을 한 장 이상 골라 주세요.");
      const dup = list.find((g) => have.has(g.title));
      if (dup) throw new Error(`${dup.title}는 이미 있어요. 시작 회차를 바꿔 주세요.`);
      let from = Math.floor(Number(start.value)) || 0;
      try {
        await uploadEpisodes(w, list, (g) => {
          items = items.filter((it) => !g.items.includes(it));
          g.items.forEach((it) => URL.revokeObjectURL(it.url));
          start.value = String(++from);
        });
      } catch (e) { w = db.works.find((x) => x.id === w.id) || w; paint(); throw e; }
    },
  });
}

// ── 화면: 책장 ─────────────────────────────────────
function lastRead(w) {
  const p = db.progress[w.id], i = p ? w.episodes.findIndex((e) => e.id === p.ep) : -1;
  if (i < 0) return null;
  // 다 본 화에서 멈췄으면 다음 화를 이어 볼 곳으로
  const next = p.read?.[p.ep] ? w.episodes[i + 1] : null;
  return { ep: next || w.episodes[i], at: p.at, finished: !!p.read?.[p.ep] && !next };
}
function showShelf() {
  document.title = "웹툰 보관함";
  const bytes = db.works.reduce((s, w) => s + (w.cover?.size || 0) + w.episodes.reduce((t, e) => t + e.pages.reduce((u, p) => u + p.size, 0), 0), 0);
  const recent = db.works.map((w) => ({ w, r: lastRead(w) })).filter((x) => x.r && !x.r.finished).sort((a, b) => b.r.at - a.r.at)[0];
  const works = [...db.works].sort((a, b) => b.updated.localeCompare(a.updated));
  view.replaceChildren(el("div", { class: "wrap" },
    el("header", { class: "bar" },
      el("div", { class: "brand" }, el("img", { src: "icons/icon.svg", alt: "" }), "웹툰 보관함"),
      el("button", { class: "ghost", onclick: () => { localStorage.removeItem(TOKEN_KEY); showLogin(); } }, "로그아웃"),
      works.length ? el("button", { class: "primary", onclick: () => editWork() }, "새 작품") : null),
    recent ? el("a", { class: "resume", href: `#/${recent.w.id}/${recent.r.ep.id}` }, coverEl(recent.w), el("div", {}, el("b", {}, recent.w.title), el("span", {}, recent.r.ep.title)), el("em", {}, "이어 보기")) : null,
    works.length
      ? el("main", { class: "shelf" }, works.map((w) => el("a", { class: "work", href: `#/${w.id}` }, coverEl(w), el("h2", {}, w.title),
          el("p", {}, `${w.episodes.length}화 · ${w.status === "done" ? "완결" : "연재 중"}`))))
      : el("main", { class: "empty" }, el("h2", {}, "첫 작품을 넣어 보세요"), el("p", {}, "작품을 만든 다음 회차별로 그림을 올리면 돼요."), el("button", { class: "primary", onclick: () => editWork() }, "새 작품")),
    works.length ? el("p", { class: "usage" }, `웹툰이 쓰는 용량 ${fmtSize(bytes)} (무료 ${fmtSize(FREE_BYTES).replace(".00", "")}를 다른 보관함과 함께 써요)`) : null));
}

// ── 화면: 작품 ─────────────────────────────────────
let newestFirst = false;
function showWork(w) {
  document.title = w.title;
  const p = db.progress[w.id], last = lastRead(w);
  const go = last && !last.finished ? last.ep : w.episodes[0];
  const folder = picker({ webkitdirectory: true, multiple: true }, (f) => pickFolder(w, f));
  const list = newestFirst ? [...w.episodes].reverse() : w.episodes;
  view.replaceChildren(el("div", { class: "wrap" },
    el("header", { class: "bar" }, el("a", { class: "ghost back", href: "#/" }, "← 책장"), el("button", { class: "ghost", onclick: () => editWork(w) }, "작품 고치기")),
    el("main", {},
      el("section", { class: "whead" }, coverEl(w), el("div", {},
        el("h1", {}, w.title),
        el("p", { class: "meta" }, `${w.episodes.length}화 · ${w.status === "done" ? "완결" : "연재 중"} · ${fmtDate(w.updated)}`),
        w.desc ? el("p", { class: "desc" }, w.desc) : null,
        go ? el("div", { class: "acts" }, el("a", { class: "primary", href: `#/${w.id}/${go.id}` }, last && !last.finished ? `${go.title} 이어 보기` : "첫 화부터 보기")) : null)),
      w.memo ? el("details", { class: "memo" }, el("summary", {}, "제작 메모"), el("div", {}, w.memo)) : null,
      el("div", { class: "ephead" }, el("h2", {}, "회차"),
        w.episodes.length > 1 ? el("button", { class: "ghost", onclick: () => { newestFirst = !newestFirst; showWork(w); } }, newestFirst ? "첫 화부터" : "최신 화부터") : null,
        w.episodes.length > 1 ? el("button", { class: "ghost", onclick: () => orderEpisodes(w) }, "순서 바꾸기") : null),
      el("ul", { class: "eps" }, list.map((e) => el("li", { class: p?.read?.[e.id] ? "read" : p?.ep === e.id ? "now" : null },
        el("a", { href: `#/${w.id}/${e.id}` }, el("img", { src: src(e.pages[0]), alt: "", loading: "lazy" }),
          el("div", {}, el("b", {}, e.title), el("span", {}, fmtDate(e.date) + (p?.read?.[e.id] ? " · 봤어요" : p?.ep === e.id ? " · 보는 중" : "")))),
        el("button", { class: "ghost", "aria-label": `${e.title} 고치기`, onclick: () => editEpisode(w, e) }, "고치기")))),
      el("div", { class: "acts" }, el("button", { class: w.episodes.length ? "btn" : "primary", onclick: () => editEpisode(w) }, "회차 올리기"),
        el("button", { class: "btn", onclick: () => editMany(w) }, "여러 화 한꺼번에 올리기"),
        "webkitdirectory" in folder && matchMedia("(pointer: fine)").matches ? el("button", { class: "btn", onclick: () => folder.click() }, "폴더로 올리기") : null, folder))));
}
function orderEpisodes(w) {
  const list = [...w.episodes], ul = el("ul", { class: "eps" });
  const paint = () => ul.replaceChildren(...list.map((e, i) => el("li", {}, el("a", {}, el("b", {}, e.title)),
    el("button", { type: "button", class: "ghost", "aria-label": `${e.title} 위로`, disabled: i === 0, onclick: () => { list.splice(i - 1, 0, ...list.splice(i, 1)); paint(); } }, "↑"),
    el("button", { type: "button", class: "ghost", "aria-label": `${e.title} 아래로`, disabled: i === list.length - 1, onclick: () => { list.splice(i + 1, 0, ...list.splice(i, 1)); paint(); } }, "↓"))));
  paint();
  openDialog("회차 순서", [el("button", { type: "button", class: "btn", onclick: () => { list.sort((a, b) => natural(a.title, b.title)); paint(); } }, "제목 순서로 정렬"), ul],
    { save: () => op("ep.order", { work: w.id, ids: list.map((e) => e.id) }) });
}

// ── 화면: 뷰어 ─────────────────────────────────────
let leaveReader = null;
// 보는 화면에서 자르기. 쪽을 고르고 그림에서 자를 곳을 누르면 그 자리까지 어두워지고, 저장하면 실제로 잘라요.
// 나눠 올린 긴 그림은 조각들을 한 그림으로 다뤄요. 자르는 길이는 그림 너비를 1로 본 값이에요.
function readerCut({ w, ep, imgs, strip, root, where, isAlive }) {
  const groups = [];
  ep.pages.forEach((p, n) => (p.c && groups.length ? groups.at(-1).at.push(n) : groups.push({ at: [n], crop: null, box: null })));
  const layer = el("div", { class: "cuts" });
  let on = false, side = "t", last = null;
  const place = () => {
    if (!on) return;
    const s = strip.getBoundingClientRect();
    for (const g of groups) if (g.box) {
      const a = imgs[g.at[0]].getBoundingClientRect(), z = imgs[g.at.at(-1)].getBoundingClientRect();
      Object.assign(g.box.style, { top: a.top - s.top + "px", left: a.left - s.left + "px", width: a.width + "px", height: z.bottom - a.top + "px" });
      for (const d of g.box.children) {
        const k = d.dataset.k, v = g.crop[k] * a.width;
        d.hidden = !v; d.style[k === "t" || k === "b" ? "height" : "width"] = v + "px";
      }
    }
  };
  const sides = [["t", "위"], ["b", "아래"], ["l", "왼쪽"], ["r", "오른쪽"]].map(([k, name]) =>
    [k, el("button", { type: "button", onclick: () => { side = k; paint(); } }, name)]);
  const undo = el("button", { type: "button", onclick: () => { last.box.remove(); last.crop = last.box = null; last = groups.findLast((g) => g.crop) || null; paint(); } }, "되돌리기");
  const saveBtn = el("button", { type: "button", class: "save", onclick: () => save() });
  const hint = el("p", { role: "status" });
  const quit = el("button", { type: "button", onclick: () => set(false) }, "취소");
  const bar = el("div", { class: "rbar cutbar" }, hint, el("div", { class: "seg" }, sides.map(([, b]) => b)), el("div", {}, quit, undo, saveBtn));
  const paint = () => {
    const n = groups.filter((g) => g.crop).length;
    for (const [k, b] of sides) b.setAttribute("aria-pressed", String(k === side));
    hint.textContent = { t: "누른 곳보다 위쪽이 잘려요.", b: "누른 곳보다 아래쪽이 잘려요.", l: "누른 곳보다 왼쪽이 잘려요.", r: "누른 곳보다 오른쪽이 잘려요." }[side];
    undo.disabled = !last; saveBtn.disabled = !n; saveBtn.textContent = n ? `${n}장 저장` : "저장";
    place();
  };
  const set = (v) => {
    on = v; last = null; side = "t";
    for (const g of groups) { g.box?.remove(); g.crop = g.box = null; }
    root.classList.toggle("cut", on); root.classList.remove("clean");
    paint();
  };
  const tap = (e) => {
    const n = imgs.indexOf(e.target), g = groups.find((x) => x.at.includes(n));
    if (!g || busy) return;
    const a = imgs[g.at[0]].getBoundingClientRect(), z = imgs[g.at.at(-1)].getBoundingClientRect(), W = a.width, H = z.bottom - a.top;
    const v = { t: e.clientY - a.top, b: z.bottom - e.clientY, l: e.clientX - a.left, r: a.right - e.clientX }[side];
    const c = g.crop || { t: 0, r: 0, b: 0, l: 0 }, tall = side === "t" || side === "b";
    const max = (tall ? H : W) / W - 0.03 - c[{ t: "b", b: "t", l: "r", r: "l" }[side]]; // 조금은 남겨요
    if (max <= 0) return;
    c[side] = Math.max(0, Math.min(v / W, max));
    g.crop = c; last = g;
    if (!g.box) layer.append((g.box = el("div", {}, [["t", "top"], ["b", "bottom"], ["l", "left"], ["r", "right"]].map(([k, cls]) => el("div", { class: "shade " + cls, "data-k": k })))));
    paint();
  };
  async function save() {
    const cut = groups.filter((g) => g.crop);
    if (!cut.length || busy || !confirm(`그림 ${cut.length}장을 자를까요?\n저장하면 잘린 부분은 되살릴 수 없어요.`)) return;
    const out = [], todo = []; // out: {page} 그대로, 또는 {src} 다시 올릴 것
    for (const g of groups) {
      const size = g.at.map((n) => { const p = ep.pages[n]; return (p.h || imgs[n].naturalHeight) / (p.w || imgs[n].naturalWidth); });
      const H = size.reduce((a, b) => a + b, 0);
      let y = 0, first = true;
      g.at.forEach((n, i) => {
        const p = ep.pages[n], c = g.crop, t = c ? Math.max(0, c.t - y) : 0, b = c ? Math.max(0, y + size[i] - (H - c.b)) : 0;
        y += size[i];
        if (c && size[i] - t - b < 0.002) return; // 통째로 잘린 조각
        const item = { n, c: !first, page: p, off: (o) => Math.min(1, Math.max(0, (o * size[i] - t) / (size[i] - t - b))) };
        first = false; out.push(item);
        if (t || b || c?.l || c?.r) { item.src = { page: p, crop: { t, b, l: c.l, r: c.r } }; todo.push(item); }
      });
    }
    const here = where();
    for (const b of bar.querySelectorAll("button")) b.disabled = true;
    try {
      await withJob("그림 자르는 중", todo.length, async (tick) => {
        let i = -1;
        for (const p of await uploadAll(todo.map((x) => x.src), tick)) { if (!p.c) todo[++i].up = []; todo[i].up.push(p); }
      });
      const pages = [], start = new Map();
      for (const x of out) {
        start.set(x.n, { page: pages.length, off: x.off });
        (x.up || [x.page]).forEach((p, i) => { const { c, ...rest } = p; pages.push(i || x.c ? { ...rest, c: 1 } : rest); });
      }
      try { await op("ep.save", { work: w.id, ep: { id: ep.id, title: ep.title, memo: ep.memo, pages } }); }
      catch (e) { discard(todo.flatMap((x) => x.up.map((p) => p.k))); throw e; }
      toast("잘라서 저장했어요.");
      if (!isAlive()) return;
      // 보던 그림에서 이어서
      let n = here.page;
      while (n < ep.pages.length && !start.has(n)) n++;
      const to = start.get(n), off = to ? to.off(n === here.page ? here.off : 0) : 1;
      const nw = db.works.find((x) => x.id === w.id), ne = nw?.episodes.find((x) => x.id === ep.id);
      if (!ne) return route();
      leaveReader?.(); leaveReader = null;
      showReader(nw, ne, { page: to ? to.page : pages.length - 1, off });
    } catch (e) {
      toast(e.message);
      for (const b of bar.querySelectorAll("button")) b.disabled = false;
      paint();
    }
  }
  strip.append(layer); paint();
  return { bar, set, tap, place, get on() { return on; } };
}

function showReader(w, ep, at) {
  document.title = `${ep.title} - ${w.title}`;
  const i = w.episodes.indexOf(ep), prev = w.episodes[i - 1], next = w.episodes[i + 1];
  const to = (e) => location.replace(`#/${w.id}/${e.id}`); // 뒤로 가기를 누르면 바로 작품 화면으로
  const pct = el("span");
  const imgs = ep.pages.map((p, n) => el("img", { src: src(p), width: p.w || null, height: p.h || null, alt: `${n + 1}번 그림`, class: p.c ? "c" : null, loading: n < 2 ? "eager" : "lazy", decoding: "async" }));
  const strip = el("main", { class: "strip" }, imgs);
  const toggle = (key, label) => {
    const b = el("button", { "aria-pressed": String(settings[key]), onclick: () => {
      const at = where();
      settings[key] = !settings[key]; localStorage.setItem(SET_KEY, JSON.stringify(settings));
      b.setAttribute("aria-pressed", String(settings[key])); root.classList.toggle(key, settings[key]); b.textContent = label();
      goTo(at); cut.place();
    } }, label());
    return b;
  };
  const root = el("div", { class: `reader${settings.dark ? " dark" : ""}${settings.gap ? " gap" : ""}` },
    el("div", { class: "rbar rtop" }, el("a", { href: `#/${w.id}`, "aria-label": "작품으로 돌아가기" }, "←"), el("b", {}, ep.title),
      el("button", { onclick: () => cut.set(!cut.on) }, "자르기"),
      toggle("gap", () => (settings.gap ? "붙여 보기" : "띄워 보기")), toggle("dark", () => (settings.dark ? "흰 배경" : "검은 배경"))),
    strip,
    el("div", { class: "rend" },
      ep.memo ? el("details", { class: "memo" }, el("summary", {}, "이 화의 메모"), el("div", {}, ep.memo)) : null,
      next ? el("button", { class: "primary", onclick: () => to(next) }, `다음: ${next.title}`) : el("p", {}, w.status === "done" ? "마지막 화예요." : "여기까지 올렸어요."),
      el("a", { class: "plain", href: `#/${w.id}` }, "회차 목록")),
    el("div", { class: "rbar rbot" }, el("button", { disabled: !prev, onclick: () => to(prev) }, "이전 화"), pct, el("button", { disabled: !next, onclick: () => to(next) }, "다음 화")));

  // 위치는 "몇 번째 그림의 어디쯤"으로 기억해서 화면 크기가 달라도 맞아요.
  const where = () => {
    let n = 0;
    while (n < imgs.length - 1 && imgs[n].getBoundingClientRect().bottom <= 0) n++;
    const r = imgs[n].getBoundingClientRect();
    return { page: n, off: r.height ? Math.min(1, Math.max(0, -r.top / r.height)) : 0 };
  };
  const goTo = ({ page, off }) => {
    const img = imgs[Math.min(page, imgs.length - 1)], r = img.getBoundingClientRect();
    scrollTo(0, page || off ? r.top + scrollY + r.height * off : 0);
  };
  const seen = () => strip.getBoundingClientRect().bottom <= innerHeight + 80;
  const saved = db.progress[w.id];
  let done = !!saved?.read?.[ep.id], dirty = false, timer = null, lastY = 0, alive = true;
  const save = (leaving) => {
    clearTimeout(timer); timer = null;
    if (!dirty) return;
    dirty = false;
    const body = { work: w.id, ep: ep.id, ...pos, done };
    const p = (db.progress[w.id] ||= { read: {} });
    Object.assign(p, { ep: ep.id, page: pos.page, off: pos.off, at: Date.now() });
    if (done) (p.read ||= {})[ep.id] = 1;
    post("/api/webtoon/progress", body, leaving ? { keepalive: true } : {}).catch(() => { if (alive) dirty = true; });
  };
  let pos = { page: 0, off: 0 };
  const onScroll = () => {
    if (!alive) return;
    pos = where();
    if (seen()) done = true;
    const h = strip.offsetHeight - innerHeight;
    pct.textContent = `${h > 0 ? Math.min(100, Math.max(0, Math.round((scrollY / h) * 100))) : 100}%`;
    if (Math.abs(scrollY - lastY) > 12) { root.classList.toggle("clean", scrollY > lastY && scrollY > 80 && !seen()); lastY = scrollY; }
    dirty = true;
    timer ||= setTimeout(() => save(), 4000);
  };
  // 화면을 돌리면 그림 크기가 바뀌니, 보던 컷으로 다시 맞춰요. (주소창이 접혀 높이만 바뀔 때는 그대로)
  let width = innerWidth;
  const onResize = () => {
    if (innerWidth === width) return;
    width = innerWidth;
    goTo(pos); lastY = scrollY; cut.place();
  };
  const onHide = () => { if (document.hidden) save(true); };
  const onKey = (e) => {
    if (e.ctrlKey || e.altKey || e.metaKey || busy) return;
    if (cut.on) { if (e.key === "Escape") cut.set(false); return; }
    if (e.key === "ArrowRight" && next) to(next);
    else if (e.key === "ArrowLeft" && prev) to(prev);
    else if (e.key === "Escape") location.hash = `#/${w.id}`;
  };
  const cut = readerCut({ w, ep, imgs, strip, root, where, isAlive: () => alive });
  root.append(cut.bar);
  strip.addEventListener("click", (e) => (cut.on ? cut.tap(e) : root.classList.toggle("clean")));
  view.replaceChildren(root);
  // 다 본 화를 다시 열면 처음부터
  goTo(at || (saved?.ep === ep.id && !done ? { page: saved.page || 0, off: saved.off || 0 } : { page: 0, off: 0 }));
  lastY = scrollY;
  onScroll();
  addEventListener("scroll", onScroll, { passive: true });
  addEventListener("resize", onResize);
  document.addEventListener("visibilitychange", onHide);
  addEventListener("pagehide", onHide);
  document.addEventListener("keydown", onKey);
  leaveReader = () => {
    save(true); alive = false;
    removeEventListener("scroll", onScroll);
    removeEventListener("resize", onResize);
    document.removeEventListener("visibilitychange", onHide);
    removeEventListener("pagehide", onHide);
    document.removeEventListener("keydown", onKey);
  };
}

// ── 길 찾기 + 로그인 ───────────────────────────────
function route() {
  leaveReader?.(); leaveReader = null;
  if (!db.at) return;
  const [, id, epId] = location.hash.split("/");
  const w = db.works.find((x) => x.id === id), ep = w?.episodes.find((e) => e.id === epId);
  if (w && ep) return showReader(w, ep);
  if (w) showWork(w); else showShelf();
}
addEventListener("hashchange", () => { for (const d of document.querySelectorAll("dialog")) if (!busy) d.close(); route(); if (!leaveReader) scrollTo(0, 0); });
// 오래 열어 둔 화면으로 돌아오면 목록과 그림 주소를 새로 받아요.
document.addEventListener("visibilitychange", () => {
  if (document.hidden || !db.at || Date.now() - db.at < 10 * 60000 || busy || document.querySelector("dialog")) return;
  refresh().then(() => { if (!leaveReader) route(); }).catch(() => {});
});

function showLogin(msg = "") {
  leaveReader?.(); leaveReader = null;
  for (const d of document.querySelectorAll("dialog")) d.close();
  db.at = 0;
  view.replaceChildren();
  $("login").hidden = false; $("err").textContent = msg; $("pw").focus();
}
$("login").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("loginBtn").disabled = true; $("err").textContent = "";
  try {
    const res = await fetch(API + "/api/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: $("pw").value }) });
    if (!res.ok) { $("err").textContent = "비밀번호가 맞지 않아요."; return; }
    localStorage.setItem(TOKEN_KEY, (await res.json()).token);
    $("pw").value = "";
    await start();
  } catch { $("err").textContent = "연결이 안 돼요. 잠시 뒤 다시 해 주세요."; }
  finally { $("loginBtn").disabled = false; }
});
async function start() {
  if (!localStorage.getItem(TOKEN_KEY)) return showLogin();
  try {
    await refresh();
    $("login").hidden = true;
    route();
  } catch (e) {
    if (e instanceof LoggedOut) return;
    $("login").hidden = true;
    view.replaceChildren(el("div", { class: "wrap empty" }, el("h2", {}, "목록을 불러오지 못했어요"), el("p", {}, "인터넷 연결을 확인해 주세요."), el("button", { class: "primary", onclick: start }, "다시 불러오기")));
  }
}
history.scrollRestoration = "manual";
start();
