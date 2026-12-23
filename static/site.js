/*
Page changes and links, on top of the snow.

The site's pages sit one behind the other in the snow: home is the deepest,
the article index is in front of it, articles are in front of that. Following a
link moves one camera between them. Going into the site steps the camera back,
so the current page shrinks and the next one, which was behind us, comes into
view from very large. Going back flies forward past the current page.

Links that leave the site first pull the snow in from the edges of the screen
into the logo (or name) of where they go.

Everything is optional: without JavaScript, WebGL or motion (the system's
"reduce motion" setting) these are ordinary pages with ordinary links.
*/
import { Snow, FOCAL } from "./snow.js";

const GAP = 2600; // distance between two pages
const FLY = 1150; // ms
const root = document.documentElement;
const still = matchMedia("(prefers-reduced-motion: reduce)").matches;

const CYCLE = 600, STORM = 60; // seconds, see weather()

const ICONS = {
	"github.com": "github", "gist.github.com": "github",
	"x.com": "x", "twitter.com": "x",
	"www.youtube.com": "youtube", "youtube.com": "youtube", "youtu.be": "youtube",
};

let snow;
let plane = null;
let busy = false;
let key = 0; // history entry we are on
const scrolls = new Map();
const pages = new Map(); // url -> promise of a parsed document

const ours = (path) => path === "/" || path === "/index.html" || path.startsWith("/articles/");
const level = (path) => (path.startsWith("/articles/") ? (path === "/articles/" ? 1 : 2) : 0);
const presence = (path) => [1, 0.75, 0.3][level(path)];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function wrap(page) {
	const p = document.createElement("div");
	p.className = "plane";
	p.append(page);
	return p;
}

function setup() {
	const back = document.createElement("canvas"), front = document.createElement("canvas");
	back.className = "snow back"; front.className = "snow front";
	for (const c of [back, front]) c.setAttribute("aria-hidden", "true");
	plane = wrap(document.querySelector(".page"));
	document.body.prepend(back, plane, front);
	try {
		snow = new Snow(back, front);
	} catch (e) {
		console.warn("no snow:", e.message);
		back.remove(); front.remove();
		return false;
	}
	snow.presence = snow.presenceTarget = presence(location.pathname);
	snow.column = plane.firstElementChild.offsetWidth;
	return true;
}

function watch() {
	addEventListener("resize", () => { snow.resize(); snow.column = plane.firstElementChild.offsetWidth; });
	addEventListener("pointermove", (e) => snow.pointerMove(e.clientX, e.clientY, e.timeStamp), { passive: true });
	addEventListener("pointerdown", (e) => {
		if (e.target.closest("a")) return;
		snow.puff(e.clientX, e.clientY, 26, 0, 0, 330);
	}, { passive: true });
	root.addEventListener("pointerleave", () => snow.pointerGone());
	for (const type of ["pointerup", "pointercancel"])
		addEventListener(type, (e) => { if (e.pointerType !== "mouse") snow.pointerGone(); }, { passive: true });
}

// Scrolling moves the camera, but it glides after the page instead of copying
// it. The browser scrolls the page on its own thread, so copying is always a
// frame late and one notch of the wheel reads as a jerk. A critically damped
// spring starts from rest, catches up and settles with no overshoot.
const glide = { page: 0, left: 0, v: 0 };
function follow(dt) {
	const delta = scrollY - glide.page;
	glide.page = scrollY;
	glide.left += delta; // distance the camera still has to go
	const k = 6.5, e = Math.exp(-k * dt);
	const a = -glide.left, b = glide.v + k * a;
	const x = (a + b * dt) * e;
	glide.v = (b - k * (a + b * dt)) * e;
	snow.cam.y += x - a;
	glide.left = -x;
}
// the page was put somewhere, not scrolled there: the snow stays where it is
function jump(y) {
	scrollTo({ top: y, behavior: "instant" });
	glide.page = scrollY;
}

// A breeze, and one minute of storm in every ten. Each visit starts at a random
// point of that cycle, so the storm can come at any time.
let clock = +(sessionStorage.getItem("clock") ?? Math.random() * CYCLE);
function weather(dt) {
	clock = (clock + Math.min(dt, 1)) % CYCLE;
	const storm = clock > CYCLE - STORM;
	const want = still ? "calm" : storm ? "storm" : "breeze";
	if (want !== snow.weather) {
		snow.weather = want;
		snow.nextGust = snow.time + 3;
	}
}

function loop() {
	let last = performance.now();
	const tick = (now) => {
		const dt = (now - last) / 1000;
		last = now;
		if (!busy) follow(Math.min(dt, 0.05));
		weather(dt);
		snow.frame(dt);
		requestAnimationFrame(tick);
	};
	requestAnimationFrame(tick);
}

// --- changing pages ---------------------------------------------------------

function load(url) {
	const k = url.pathname;
	if (!pages.has(k)) {
		const p = fetch(url).then(async (r) => {
			if (!r.ok) throw new Error(r.status);
			const doc = new DOMParser().parseFromString(await r.text(), "text/html");
			if (!doc.querySelector(".page")) throw new Error("not one of our pages");
			return doc;
		});
		p.catch(() => pages.delete(k));
		pages.set(k, p);
	}
	return pages.get(k);
}

// Pin a plane to the screen for the flight. A page that will be seen from far
// away keeps one screen of itself above and below the view (`spare`), so that it
// still fills the view when it is small.
function pin(p, scroll, spare) {
	const H = snow.h, m = spare ? H : 0;
	p.classList.add("flying");
	p.style.top = -m + "px";
	p.style.height = H + 2 * m + "px";
	p.firstElementChild.style.top = m - scroll + "px";
	p.style.transformOrigin = `50% ${m + H / 2}px`;
	hide(p);
}

// Out of sight, but drawn at its real size. The browser paints a plane once, at
// the size it is first shown, and then only stretches it (will-change in
// main.css). First shown at 20x, a page needs hundreds of tiles: phones ran out
// of memory for them and the sides of the page stayed empty for seconds.
function hide(p) {
	p.style.opacity = 0.004;
	p.style.transform = "scale(1)";
}
const frames = (n) => new Promise((r) => { const f = () => (n-- ? requestAnimationFrame(f) : r()); f(); });
function unpin(p) {
	p.classList.remove("flying");
	p.removeAttribute("style");
	p.firstElementChild.style.top = "";
}

// Draw a plane as seen from `d` in front of it.
function show(p, d) {
	if (d < 45) return hide(p);
	const near = Math.min(1, Math.max(0, (d - 45) / 520));
	const far = Math.min(1, Math.max(0, (GAP * 0.92 + FOCAL - d) / (GAP * 0.62)));
	p.style.opacity = near * near * far;
	p.style.transform = `scale(${FOCAL / d})`;
}

const ease = (u) => (u < 0.5 ? 8 * u ** 4 : 1 - (-2 * u + 2) ** 4 / 2);

function animate(ms, draw) {
	return new Promise((done) => {
		const t0 = performance.now();
		const f = () => {
			const u = Math.min(1, (performance.now() - t0) / ms);
			draw(u);
			if (u < 1) requestAnimationFrame(f); else done();
		};
		f();
	});
}

async function go(url, { push = true, scroll = 0 } = {}) {
	if (busy) return;
	busy = true;
	const from = level(plane.dataset.path || location.pathname);
	let doc;
	try {
		doc = await load(url);
	} catch {
		location.href = url.href;
		return;
	}
	scrolls.set(key, scrollY);
	if (push) {
		key = Date.now();
		history.pushState({ key }, "", url.href);
	}
	document.title = doc.title;
	const to = level(url.pathname);
	const next = wrap(document.importNode(doc.querySelector(".page"), true));
	next.dataset.path = url.pathname;
	const old = plane;
	snow.presenceTarget = presence(url.pathname);

	const cam = snow.cam;
	const steps = Math.min(Math.abs(to - from), 1) || 0;
	const dir = to >= from ? 1 : -1; // 1: the camera steps back
	pin(old, scrollY, dir > 0);
	show(old, FOCAL);
	pin(next, scroll, dir < 0);
	old.after(next);
	await frames(2); // paint the new page before anything moves

	if (still) {
		next.style.opacity = 0;
		await animate(160, (u) => { next.style.opacity = u; old.style.opacity = 1 - u; });
	} else if (!steps) {
		// two pages side by side at the same depth
		const x = cam.x, w = snow.w * 1.15;
		await animate(FLY * 0.8, (u) => {
			const e = ease(u);
			cam.x = x + w * e;
			next.style.opacity = 1;
			old.style.transform = `translateX(${-w * e}px)`;
			next.style.transform = `translateX(${w * (1 - e)}px)`;
		});
		for (let i = 0; i < snow.x.length; i++) snow.x[i] -= w;
		snow.prev.x -= w;
		cam.x = x;
	} else {
		await animate(FLY, (u) => {
			const s = dir * GAP * ease(u);
			cam.z = FOCAL + s;
			show(old, FOCAL + s);
			show(next, FOCAL + s - dir * GAP);
		});
		snow.rebase(0, -dir * GAP);
	}

	old.remove();
	plane = next;
	unpin(next);
	jump(scroll);
	snow.column = plane.firstElementChild.offsetWidth;
	busy = false;
	const h = plane.querySelector("h1");
	if (h) { h.tabIndex = -1; h.focus({ preventScroll: true }); }
	// back/forward pressed during the flight
	if (location.pathname !== url.pathname) arrive();
}

function arrive() {
	const k = history.state?.key || 0;
	if (location.pathname === (plane.dataset.path || "")) { key = k; return; }
	const from = key;
	scrolls.set(from, scrollY);
	key = k;
	const scroll = scrolls.get(k) || 0;
	// go() stores the scroll under the current key, so hand it the old one
	key = from;
	const done = go(new URL(location.href), { push: false, scroll });
	key = k;
	return done;
}

// --- leaving the site -------------------------------------------------------

async function outline(link, url) {
	// the points the snow should form: an icon we have, or the site's name
	const icon = url.protocol === "mailto:" ? "email" : ICONS[url.host];
	const size = Math.min(snow.w * 0.72, snow.h * 0.56, 460);
	const c = document.createElement("canvas");
	const g = c.getContext("2d", { willReadFrequently: true });
	if (icon) {
		const img = new Image(512, 512);
		img.src = `/static/${icon}.svg`;
		await img.decode();
		c.width = c.height = Math.round(size);
		g.drawImage(img, 0, 0, size, size);
	} else {
		const name = url.origin === location.origin ? link.textContent.trim() : url.host.replace(/^www\./, "");
		const font = (px) => `700 ${px}px "PT Serif", serif`;
		g.font = font(100);
		const px = Math.min(150, (snow.w * 0.82 * 100) / g.measureText(name).width);
		g.font = font(px);
		c.width = Math.ceil(g.measureText(name).width) + 4;
		c.height = Math.ceil(px * 1.35);
		g.font = font(px);
		g.fillStyle = "#fff";
		g.fillText(name, 2, px);
	}
	const { data, width, height } = g.getImageData(0, 0, c.width, c.height);
	const solid = (x, y) => {
		const o = ((y | 0) * width + (x | 0)) * 4;
		return data[o + 3] > 120 && data[o] > 60; // the envelope's lines are dark: leave them open
	};
	let area = 0;
	for (let y = 0; y < height; y += 2) for (let x = 0; x < width; x += 2) if (solid(x, y)) area += 4;
	const step = Math.max(2.1, Math.sqrt(area / 4200));
	const points = [];
	for (let y = step / 2; y < height; y += step)
		for (let x = step / 2; x < width; x += step) {
			const px = x + (Math.random() - 0.5) * step * 0.8, py = y + (Math.random() - 0.5) * step * 0.8;
			if (px >= 0 && py >= 0 && px < width && py < height && solid(px, py)) points.push([px - width / 2, py - height / 2]);
		}
	for (let i = points.length - 1; i > 0; i--) { const j = (Math.random() * (i + 1)) | 0; [points[i], points[j]] = [points[j], points[i]]; }
	return points;
}

let leaving = 0, leftAt = 0;
async function leave(link, url) {
	if (busy) return;
	busy = true;
	const id = ++leaving;
	const cam = snow.cam;
	leftAt = scrollY;
	pin(plane, scrollY, true);
	show(plane, FOCAL);
	const mail = url.protocol === "mailto:";
	snow.gather(await outline(link, url), 0.7);
	await animate(1020, (u) => {
		const e = ease(u);
		plane.style.opacity = 1 - 0.93 * e;
		plane.style.transform = `scale(${1 - 0.1 * e})`;
		cam.z = FOCAL + 110 * e;
	});
	if (id !== leaving) return;
	location.href = url.href;
	// Usually the page is gone by now. If not (mail, a stopped load), come back.
	await wait(mail ? 900 : 9000);
	if (id === leaving && busy) back();
}

function back() {
	leaving++;
	snow.release();
	const cam = snow.cam, z = cam.z, o = +plane.style.opacity || 0;
	snow.resize();
	return animate(700, (u) => {
		const e = ease(u);
		cam.z = z + (FOCAL - z) * e;
		plane.style.opacity = o + (1 - o) * e;
		plane.style.transform = `scale(${FOCAL / cam.z})`;
	}).then(() => { unpin(plane); jump(leftAt); busy = false; });
}

// --- links ------------------------------------------------------------------

function links() {
	const target = (e) => {
		const a = e.target.closest?.("a[href]");
		if (!a || a.target || a.hasAttribute("download") || a.getAttribute("href").startsWith("#")) return null;
		return a;
	};
	document.addEventListener("click", (e) => {
		if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
		const a = target(e);
		if (!a) return;
		const url = new URL(a.href);
		if (busy) { e.preventDefault(); return; }
		if (url.origin === location.origin && ours(url.pathname)) {
			if (url.pathname === location.pathname) return;
			e.preventDefault();
			go(url);
		} else if (!still && /^(https?|mailto):$/.test(url.protocol)) {
			e.preventDefault();
			leave(a, url);
		}
	});
	// fetch our own pages as soon as a link is pointed at
	const warm = (e) => {
		const a = target(e);
		if (!a) return;
		const url = new URL(a.href);
		if (url.origin === location.origin && ours(url.pathname)) load(url).catch(() => {});
	};
	document.addEventListener("pointerover", warm, { passive: true });
	document.addEventListener("focusin", warm);
	addEventListener("popstate", () => { if (!busy) arrive(); });
	// Back from another site, with this page restored as it was left
	addEventListener("pageshow", (e) => { if (e.persisted && busy) back(); });
}

// the "Dynamic" link under the picture on the home page
document.addEventListener("click", (e) => {
	if (!e.target.closest("[data-refresh-art]")) return;
	e.preventDefault();
	const img = document.getElementById("art");
	img.src = img.src.split("?")[0] + "?t=" + Date.now();
});

if (setup()) {
	history.scrollRestoration = "manual";
	key = history.state?.key || Date.now();
	history.replaceState({ key }, "");
	const saved = +sessionStorage.getItem("scroll:" + location.pathname);
	if (saved && performance.getEntriesByType("navigation")[0]?.type !== "navigate") jump(saved);
	glide.page = scrollY;
	addEventListener("pagehide", () => {
		sessionStorage.setItem("scroll:" + location.pathname, busy ? leftAt : scrollY);
		sessionStorage.setItem("clock", clock);
	});
	plane.dataset.path = location.pathname;
	links();
	watch();
	loop();
	root.classList.add("snowing");
}

export { snow }; // for the console and tests
