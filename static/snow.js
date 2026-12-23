/*
The snow. A real 3D volume of flakes in front of and behind the page, seen by
one camera. Raw WebGL2, no libraries.

Units are CSS pixels. The page is a plane at z = 0 and the camera rests FOCAL
in front of it, so at rest one world unit on the page is one pixel. Scrolling
moves the camera down, which is why near flakes rush past faster than far ones.
site.js moves the camera in z to change pages.

Physics runs on the CPU (a few thousand flakes): each flake is dragged towards
the local wind plus its own fall speed, so gusts and the cursor leave wakes.
Drawing is two canvases, one behind the text and one in front of it.

Earlier ideas (snow settling on the letters, a gust that wipes the page away)
are on the local snow-ideas branch.
*/

export const FOCAL = 1000;
const NEAR = 70;
const FAR = 3000;
const MAX = 9000;
const IDLE = 2; // seconds before a resting cursor stops pushing the snow
const SHUTTER = 0.021; // seconds of motion blur

export const WEATHER = {
	calm: { flakes: 0.8, wind: 10, turb: 13, gust: 55, every: [14, 26], haze: 0.35 },
	breeze: { flakes: 1, wind: 34, turb: 20, gust: 330, every: [8, 16], haze: 0.6 },
	storm: { flakes: 1.7, wind: 330, turb: 85, gust: 820, every: [2.5, 6], haze: 1 },
};

const rand = (a, b) => a + Math.random() * (b - a);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const smooth = (a, b, v) => {
	const t = clamp((v - a) / (b - a), 0, 1);
	return t * t * (3 - 2 * t);
};

const FLAKE_VS = `#version 300 es
layout(location=0) in vec2 corner;
layout(location=1) in vec3 pos;   // relative to the camera, z = distance
layout(location=2) in vec3 vel;   // relative to the camera
layout(location=3) in vec2 look;  // radius, alpha
uniform vec2 res; uniform float focal, shutter;
out vec2 v; out float vLen, vR, vSoft, vA, vNear;
void main() {
	vec2 p0 = pos.xy * focal / pos.z;
	vec3 q = pos - vel * shutter;
	q.z = max(q.z, 30.);
	vec2 ax = p0 - q.xy * focal / q.z;
	float len = length(ax);
	vec2 dir = len > .01 ? ax / len : vec2(1, 0);
	len = min(len, 320.);
	float r = look.x * focal / pos.z;
	float a = look.y;
	// the lens is focused on the page: near flakes go soft and big
	float coc = pos.z < focal ? 2.2 * (focal - pos.z) / pos.z : .5 * (pos.z - focal) / pos.z;
	float soft = .55 + coc;
	a *= pow(r / (r + coc * .8), 1.6);
	if (r < .6) { a *= r / .6; r = .6; }
	a *= pow(r / (r + len * .35), .55);
	float h = r + soft + 1.;
	vec2 l = vec2(corner.x * (len * .5 + h), corner.y * h);
	vec2 c = p0 - dir * len * .5 + dir * l.x + vec2(-dir.y, dir.x) * l.y;
	v = l; vLen = len * .5; vR = r; vSoft = soft; vA = a;
	vNear = smoothstep(2600., 700., pos.z);
	gl_Position = vec4(c.x * 2. / res.x, -c.y * 2. / res.y, 0, 1);
}`;
const FLAKE_FS = `#version 300 es
precision highp float;
in vec2 v; in float vLen, vR, vSoft, vA, vNear; out vec4 o;
void main() {
	float d = length(vec2(max(abs(v.x) - vLen, 0.), v.y));
	float a = vA * (1. - smoothstep(max(vR - vSoft, 0.), vR + vSoft, d));
	// far flakes pick up the site's brown, near ones are warm white
	vec3 c = mix(vec3(.63, .55, .52), vec3(.97, .95, .93), vNear);
	o = vec4(c * a, a);
}`;
// Drifting haze behind everything, brighter while a gust passes. It is all blur,
// so it is worked out on a tiny texture and stretched: at 4K the full-size
// version was the most expensive thing on the page.
const HAZE_W = 192, HAZE_H = 120;
const HAZE_VS = `#version 300 es
layout(location=0) in vec2 corner; out vec2 uv;
void main() { uv = corner; gl_Position = vec4(corner, 0, 1); }`;
const HAZE_FS = `#version 300 es
precision highp float;
in vec2 uv; out vec4 o; uniform vec2 res, drift; uniform float zoom;
float h(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float n(vec2 p) { vec2 i = floor(p), f = fract(p); f = f*f*(3.-2.*f);
	return mix(mix(h(i), h(i+vec2(1,0)), f.x), mix(h(i+vec2(0,1)), h(i+vec2(1,1)), f.x), f.y); }
void main() {
	vec2 p = uv * res / 900. * zoom + drift;
	float f = n(p) * .55 + n(p * 2.1 + 7.) * .3 + n(p * 4.3 + 3.) * .15;
	f = smoothstep(.35, .95, f + .12 * uv.y);
	o = vec4(f);
}`;
const STRETCH_FS = `#version 300 es
precision highp float;
in vec2 uv; out vec4 o; uniform sampler2D tex; uniform float amount;
void main() {
	float a = texture(tex, uv * .5 + .5).r * amount;
	// a little noise, or such dark gradients show bands
	a = max(a + (fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(.06711056, .00583715)))) - .5) / 255., 0.);
	o = vec4(vec3(.60, .53, .50) * a, a);
}`;

class Layer {
	constructor(canvas, haze) {
		this.canvas = canvas;
		const gl = (this.gl = canvas.getContext("webgl2", {
			alpha: true, premultipliedAlpha: true, antialias: false, depth: false,
			powerPreference: "low-power",
		}));
		if (!gl) throw new Error("no webgl2");
		this.flakes = this.program(FLAKE_VS, FLAKE_FS, ["res", "focal", "shutter"]);
		if (haze) {
			this.haze = this.program(HAZE_VS, HAZE_FS, ["res", "drift", "zoom"]);
			this.stretch = this.program(HAZE_VS, STRETCH_FS, ["amount"]);
			gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
			gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, HAZE_W, HAZE_H);
			for (const k of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, k, gl.CLAMP_TO_EDGE);
			for (const k of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.texParameteri(gl.TEXTURE_2D, k, gl.LINEAR);
			this.fbo = gl.createFramebuffer();
			gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
			gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, gl.getParameter(gl.TEXTURE_BINDING_2D), 0);
			gl.bindFramebuffer(gl.FRAMEBUFFER, null);
		}
		this.vao = gl.createVertexArray();
		gl.bindVertexArray(this.vao);
		gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
		gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
		gl.enableVertexAttribArray(0);
		gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
		this.data = new Float32Array(MAX * 8);
		this.buf = gl.createBuffer();
		gl.bindBuffer(gl.ARRAY_BUFFER, this.buf);
		gl.bufferData(gl.ARRAY_BUFFER, this.data.byteLength, gl.DYNAMIC_DRAW);
		[[1, 3, 0], [2, 3, 12], [3, 2, 24]].forEach(([loc, size, off]) => {
			gl.enableVertexAttribArray(loc);
			gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 32, off);
			gl.vertexAttribDivisor(loc, 1);
		});
		gl.enable(gl.BLEND);
		gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
		this.n = 0;
	}
	program(vs, fs, names) {
		const gl = this.gl;
		const p = gl.createProgram();
		for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
			const s = gl.createShader(type);
			gl.shaderSource(s, src);
			gl.compileShader(s);
			if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
			gl.attachShader(p, s);
		}
		gl.linkProgram(p);
		const u = {};
		for (const n of names) u[n] = gl.getUniformLocation(p, n);
		return { p, u };
	}
	draw(w, h, haze) {
		const gl = this.gl;
		const foggy = this.haze && haze.amount > 0.003;
		if (foggy) {
			gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
			gl.viewport(0, 0, HAZE_W, HAZE_H);
			gl.disable(gl.BLEND);
			gl.useProgram(this.haze.p);
			gl.uniform2f(this.haze.u.res, w, h);
			gl.uniform2f(this.haze.u.drift, haze.x, haze.y);
			gl.uniform1f(this.haze.u.zoom, haze.zoom);
			gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
			gl.enable(gl.BLEND);
			gl.bindFramebuffer(gl.FRAMEBUFFER, null);
		}
		gl.viewport(0, 0, this.canvas.width, this.canvas.height);
		gl.clearColor(0, 0, 0, 0);
		gl.clear(gl.COLOR_BUFFER_BIT);
		if (foggy) {
			gl.useProgram(this.stretch.p);
			gl.uniform1f(this.stretch.u.amount, haze.amount);
			gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
		}
		if (!this.n) return;
		gl.useProgram(this.flakes.p);
		gl.uniform2f(this.flakes.u.res, w, h);
		gl.uniform1f(this.flakes.u.focal, FOCAL);
		gl.uniform1f(this.flakes.u.shutter, SHUTTER);
		gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.data, 0, this.n * 8);
		gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.n);
	}
}

export class Snow {
	constructor(back, front) {
		this.back = new Layer(back, true);
		this.front = new Layer(front, false);
		const f = () => new Float32Array(MAX);
		Object.assign(this, {
			x: f(), y: f(), z: f(), vx: f(), vy: f(), vz: f(),
			r: f(), a: f(), fall: f(), drag: f(), phase: f(), age: f(),
			tx: f(), ty: f(), sx: f(), sy: f(), sz: f(), delay: f(),
			mode: new Uint8Array(MAX), // 0 falling, 1 gathering into a shape, 2 unused
		});
		this.cam = { x: 0, y: 0, z: FOCAL };
		this.prev = { x: 0, y: 0, z: FOCAL };
		this.time = rand(0, 100);
		this.weather = "breeze";
		this.air = { ...WEATHER.breeze }; // the weather right now, easing towards this.weather
		this.gusts = [];
		this.nextGust = this.time + 3.5;
		// force: how much the cursor pushes the snow, 0 to 1 (see step)
		this.pointer = { x: -1e4, y: -1e4, vx: 0, vy: 0, seen: false, force: 0, moved: -1e4 };
		this.presence = 1; // how strong the snow is on this page, eased
		this.presenceTarget = 1;
		this.wind = { x: 0, y: 0, z: 0 };
		this.haze = { x: 0, y: 0, amount: 0, zoom: 1 };
		this.slow = 0; // frame-time governor
		this.quality = 1;
		this.shape = null;
		this.column = 720; // width of the text, for keeping it readable
		this.resize();
		this.cam.y = this.prev.y = this.h / 2;
		this.count = this.target();
		for (let i = 0; i < MAX; i++) {
			this.birth(i);
			if (i >= this.count) this.mode[i] = 2;
			else this.place(i, "any");
		}
	}

	// The canvases are 100lvh tall, so a phone's address bar sliding in and out
	// changes nothing here. A real resize only moves the camera; no flake resets.
	resize() {
		const c = this.back.canvas;
		const w = c.clientWidth, h = c.clientHeight;
		const dpr = Math.min(window.devicePixelRatio || 1, 2);
		if (w === this.w && h === this.h && dpr === this.dpr) return;
		Object.assign(this, { w, h, dpr });
		for (const l of [this.back, this.front]) {
			l.canvas.width = Math.round(w * dpr);
			l.canvas.height = Math.round(h * dpr);
		}
		this.cam.x = this.prev.x = w / 2;
	}

	target() {
		const base = clamp((this.w * this.h) / 320, 1500, 6000);
		return Math.round(base * this.air.flakes * this.quality * (0.45 + 0.55 * this.presence));
	}

	birth(i) {
		const big = Math.random();
		this.r[i] = 0.7 + big * big * big * 1.7;
		this.a[i] = rand(0.55, 1);
		this.fall[i] = rand(34, 62) + big * 34;
		this.drag[i] = rand(1.6, 3.4) - big * 0.7;
		this.phase[i] = rand(0, 6.28);
	}

	depth() {
		return NEAR * 1.6 + (FAR - NEAR * 1.6) * Math.pow(Math.random(), 0.62);
	}

	edge(d) {
		const s = d / FOCAL;
		return [(this.w / 2 + 50) * s, (this.h / 2 + 50) * s];
	}

	place(i, where, sx = 0, sy = 0) {
		const c = this.cam;
		const d = where === "far" ? FAR - rand(0, 500) : this.depth();
		const [ex, ey] = this.edge(d);
		let x = rand(-ex, ex), y = rand(-ey, ey);
		if (where === "side") {
			// come in from the edge the wind or the camera is bringing us
			if (sx) x = sx * ex; else if (sy) y = sy * ey;
			else if (Math.random() < this.w / (this.w + this.h)) y = Math.random() < 0.5 ? -ey : ey;
			else x = Math.random() < 0.5 ? -ex : ex;
			// entering as the camera backs away: scatter them, or a whole frame's
			// worth lines up along the screen's edge and shows as a rectangle
			if (!sx && !sy) { const k = rand(0.45, 1.05); x *= k; y *= k; }
		}
		this.x[i] = c.x + x; this.y[i] = c.y + y; this.z[i] = c.z - d;
		this.vx[i] = this.wind.x; this.vy[i] = this.fall[i]; this.vz[i] = this.wind.z;
		this.age[i] = where === "any" ? rand(-0.6, 0) : where === "far" || !(sx || sy) ? 0 : 1;
	}

	// Shift the world so that a new page's plane becomes z = 0 again.
	rebase(dy, dz) {
		for (let i = 0; i < MAX; i++) { this.y[i] += dy; this.z[i] += dz; }
		for (const c of [this.cam, this.prev]) { c.y += dy; c.z += dz; }
	}

	gust(strength, dir = Math.random() < 0.78 ? 1 : -1, dur = rand(2.6, 4.6)) {
		this.gusts.push({ t: this.time, strength, dir, dur });
	}

	pointerMove(x, y, now) {
		const p = this.pointer;
		const dt = Math.max((now - (p.t || 0)) / 1000, 0.004);
		if (p.seen && dt < 0.15) {
			p.vx += (clamp((x - p.x) / dt, -2600, 2600) - p.vx) * 0.45;
			p.vy += (clamp((y - p.y) / dt, -2600, 2600) - p.vy) * 0.45;
		}
		Object.assign(p, { x, y, t: now, seen: true, moved: this.time });
	}

	// The cursor left the window, or the finger was lifted.
	pointerGone() {
		this.pointer.moved = -1e4;
		this.pointer.t = 0;
	}

	// Kick up n flakes at a point on the screen (a click).
	puff(px, py, n, vx, vy, spread) {
		const x = this.cam.x + px - this.w / 2, y = this.cam.y + py - this.h / 2;
		for (let k = 0; k < n; k++) {
			const i = (Math.random() * this.count) | 0;
			if (this.mode[i]) continue;
			const ang = rand(0, 6.28), s = Math.sqrt(Math.random()) * spread;
			this.x[i] = x + rand(-3, 3); this.y[i] = y + rand(-3, 3); this.z[i] = this.cam.z - FOCAL + rand(-4, 54);
			this.vx[i] = vx + Math.cos(ang) * s;
			this.vy[i] = vy + Math.sin(ang) * s - spread * 0.25;
			this.vz[i] = rand(-0.3, 1) * spread;
			this.age[i] = 1;
		}
	}

	// Fly flakes in from beyond the screen's edges to form a shape.
	// points: [x, y] offsets in px from the middle of the screen.
	gather(points, seconds) {
		const c = this.cam;
		const n = Math.min(points.length, MAX - this.count);
		this.shape = { t: this.time, dur: seconds, n };
		for (let k = 0; k < n; k++) {
			const i = MAX - 1 - k;
			this.birth(i);
			this.mode[i] = 1;
			this.r[i] = rand(1.2, 2.1);
			this.a[i] = rand(0.8, 1);
			this.age[i] = 1;
			const [px, py] = points[k];
			this.tx[i] = px; this.ty[i] = py;
			const ang = Math.atan2(py, px) + rand(-0.9, 0.9), far = Math.hypot(this.w, this.h) * rand(0.55, 0.95);
			this.sx[i] = Math.cos(ang) * far; this.sy[i] = Math.sin(ang) * far; this.sz[i] = rand(-700, 550);
			this.delay[i] = Math.random() * 0.3;
			this.x[i] = c.x + this.sx[i]; this.y[i] = c.y + this.sy[i]; this.z[i] = c.z - FOCAL + this.sz[i];
		}
	}

	// Let the shape go: the wind takes it.
	release() {
		if (!this.shape) return;
		this.shape = null;
		for (let i = 0; i < MAX; i++) {
			if (this.mode[i] !== 1) continue;
			this.mode[i] = 3; // falls normally, and is not replaced once it leaves
			this.vx[i] = rand(60, 420); this.vy[i] = rand(-160, 90); this.vz[i] = rand(-120, 260);
		}
		this.gust(520, 1, 2.6);
	}

	step(dt) {
		const W = this.air, goal = WEATHER[this.weather];
		for (const k of ["flakes", "wind", "turb", "gust", "haze"]) W[k] += (goal[k] - W[k]) * Math.min(1, dt / 5);
		W.every = goal.every;
		const t = (this.time += dt);
		const c = this.cam;
		const cvx = clamp((c.x - this.prev.x) / dt, -6000, 6000);
		const cvy = clamp((c.y - this.prev.y) / dt, -6000, 6000);
		const cvz = clamp((c.z - this.prev.z) / dt, -9000, 9000);
		Object.assign(this.prev, c);

		this.presence += (this.presenceTarget - this.presence) * Math.min(1, dt * 1.6);
		if (t > this.nextGust) {
			this.gust(W.gust * rand(0.55, 1.1));
			this.nextGust = t + rand(...W.every);
		}
		this.gusts = this.gusts.filter((g) => t - g.t < g.dur + 4);
		const w = this.wind;
		w.x = W.wind * (1 + 0.5 * Math.sin(t * 0.13) + 0.25 * Math.sin(t * 0.41));
		w.y = W.wind * 0.12 * Math.sin(t * 0.23);
		w.z = W.wind * (0.22 + 0.3 * Math.sin(t * 0.19));
		let blow = 0;
		for (const g of this.gusts) blow += g.strength * this.envelope(g, t);
		this.blow = blow + Math.abs(w.x);

		const hz = this.haze;
		hz.x -= ((w.x + blow) * dt) / 900 * 0.35 + 0.006 * dt;
		hz.y += 0.012 * dt;
		hz.zoom = clamp(FOCAL / 1000 * (0.75 + c.z / 4000), 0.6, 2);
		hz.amount += ((0.05 + 0.1 * Math.min(1, this.blow / 700)) * W.haze * (0.4 + 0.6 * this.presence) - hz.amount) * Math.min(1, dt * 1.5);

		// grow or shrink towards the wanted number, from off screen
		const want = Math.min(this.target(), MAX - 1);
		while (this.count < want) { const i = this.count++; if (this.mode[i] === 2) { this.mode[i] = 0; this.birth(i); this.place(i, "side"); } }
		// The cursor keeps a small clearing around itself while it is in use. Left
		// alone for IDLE seconds, it fades to nothing until the next move. When the
		// cursor moves again it opens just as gently, so the snow that has drifted
		// in is eased aside, not thrown.
		const p = this.pointer;
		const awake = t - p.moved < IDLE;
		p.force += ((awake ? 1 : 0) - p.force) * Math.min(1, dt / (awake ? 0.7 : 0.5));
		const speed = Math.hypot(p.vx, p.vy);
		const reach = 150, reach2 = reach * reach;
		const X = this.x, Y = this.y, Z = this.z, VX = this.vx, VY = this.vy, VZ = this.vz;
		const bd = this.back.data, fd = this.front.data;
		let nb = 0, nf = 0;
		const turb = W.turb;
		const halfW = this.w / 2 + 50, halfH = this.h / 2 + 50;
		const quiet = 0.95 * (1 - this.presence);
		const calmFront = 0.3 + 0.7 * this.presence;

		for (let i = 0; i < MAX; i++) {
			const m = this.mode[i];
			if (m === 2) continue;
			let d = c.z - Z[i];
			if (m === 1) {
				// gathering: a curved path in from the edge, then hold and shimmer
				const s = this.shape;
				const u = clamp((t - s.t - this.delay[i]) / s.dur, 0, 1);
				const e = u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;
				const ang = (1 - e) * (1 - e) * 1.5, ca = Math.cos(ang), sa = Math.sin(ang);
				const mx = this.sx[i] + (this.tx[i] - this.sx[i]) * e, my = this.sy[i] + (this.ty[i] - this.sy[i]) * e;
				const sh = 0.7 * Math.sin(t * 2.3 + this.phase[i]) * e;
				const nx = c.x + mx * ca - my * sa + sh, ny = c.y + mx * sa + my * ca + sh * 0.6;
				const nz = c.z - FOCAL + 40 + this.sz[i] * (1 - e);
				VX[i] = (nx - X[i]) / dt; VY[i] = (ny - Y[i]) / dt; VZ[i] = (nz - Z[i]) / dt;
				X[i] = nx; Y[i] = ny; Z[i] = nz;
				d = c.z - nz;
			} else {
				const ph = this.phase[i];
				let wx = w.x + turb * (Math.sin(Y[i] * 0.0042 + t * 0.7 + ph * 0.35) + 0.5 * Math.sin(Z[i] * 0.006 - t * 1.1 + ph));
				let wy = w.y + turb * 0.5 * Math.sin(X[i] * 0.0036 - t * 0.6 + Z[i] * 0.003);
				let wz = w.z + turb * 0.8 * Math.cos(X[i] * 0.003 + t * 0.5 + ph * 0.35);
				for (const g of this.gusts) {
					// the front of the gust travels across the screen
					const e = g.strength * this.envelope(g, t - (g.dir * (X[i] - c.x) + this.w * 0.5) / 1100 - ph * 0.03);
					wx += g.dir * e; wz += e * 0.3; wy += e * 0.12 * Math.sin(X[i] * 0.006 + t * 3 + ph);
				}
				if (d > 0 && p.force > 0.01) {
					const s = FOCAL / d;
					const dx = (X[i] - c.x) * s - (p.x - this.w / 2), dy = (Y[i] - c.y) * s - (p.y - this.h / 2);
					const q = dx * dx + dy * dy;
					if (q < reach2) {
						// dragged along by the cursor, and curling behind it
						const f = 1 - q / reach2, k = f * f * Math.min(1, dt * 9) * p.force;
						const curl = (dx * p.vy - dy * p.vx) / (reach * (speed + 60));
						VX[i] += (p.vx * 0.55 - dy * curl * 2.4 + dx * 0.9) * k;
						VY[i] += (p.vy * 0.55 + dx * curl * 2.4 + dy * 0.9) * k;
						VZ[i] += speed * 0.2 * k * Math.sin(ph * 3);
					}
				}
				const k = 1 - Math.exp(-this.drag[i] * dt);
				VX[i] += (wx - VX[i]) * k;
				VY[i] += (wy + this.fall[i] - VY[i]) * k;
				VZ[i] += (wz - VZ[i]) * k;
				X[i] += VX[i] * dt; Y[i] += VY[i] * dt; Z[i] += VZ[i] * dt;
				d = c.z - Z[i];
				this.age[i] += dt * (1.6 + Math.abs(cvz) / 350); // fade in, quickly while flying

				const ex = (halfW * d) / FOCAL, ey = (halfH * d) / FOCAL;
				const rx = X[i] - c.x, ry = Y[i] - c.y;
				if (d < NEAR) {
					if (m === 3 || i >= want) this.retire(i);
					else if (cvz < -400) this.place(i, "far");
					else this.exit(i, 0, 0, m);
					continue;
				}
				if (d > FAR) { this.exit(i, 0, 0, m); continue; }
				if (rx > ex || rx < -ex || ry > ey || ry < -ey) {
					if (m === 3 || i >= want) this.retire(i);
					else if (cvz < -400) this.place(i, "far");
					else if (rx > ex) this.exit(i, -1, 0, m);
					else if (rx < -ex) this.exit(i, 1, 0, m);
					else this.exit(i, 0, ry > ey ? -1 : 1, m);
					continue;
				}
			}
			const front = d < FOCAL;
			let a = this.a[i] * smooth(0, 1, this.age[i]) * smooth(NEAR, NEAR * 4, d) * smooth(FAR, FAR * 0.62, d);
			if (front && m !== 1) a *= calmFront * 0.85;
			if (this.shape && m !== 1) a *= 0.55;
			if (quiet > 0.01 && m !== 1) {
				// keep the column of text readable; the margins stay lively
				const off = Math.abs((X[i] - c.x) * FOCAL / d) - this.column / 2;
				a *= 1 - quiet * (1 - smooth(-60, 170, off));
			}
			if (a < 0.004) continue;
			const data = front ? fd : bd;
			const o = (front ? nf++ : nb++) * 8;
			data[o] = X[i] - c.x; data[o + 1] = Y[i] - c.y; data[o + 2] = d;
			data[o + 3] = VX[i] - cvx; data[o + 4] = VY[i] - cvy; data[o + 5] = cvz - VZ[i];
			data[o + 6] = this.r[i]; data[o + 7] = a;
		}
		while (this.count > want && this.mode[this.count - 1] === 2) this.count--;
		this.back.n = nb; this.front.n = nf;
		const decay = Math.exp(-dt * 7);
		p.vx *= decay; p.vy *= decay;
	}

	exit(i, sx, sy, m) {
		if (m === 3) return this.retire(i);
		this.birth(i);
		// Coming back only from the windward edge would leave a dense band there
		// and a gap downwind after every gust, so half fade in anywhere instead.
		if (Math.random() < 0.5) this.place(i, "any");
		else this.place(i, "side", sx, sy);
	}
	retire(i) { this.mode[i] = 2; }

	envelope(g, t) {
		const u = (t - g.t) / g.dur;
		if (u <= 0 || u >= 1) return 0;
		const s = Math.sin(Math.PI * Math.pow(u, 0.7));
		return s * s;
	}

	frame(dt) {
		this.step(clamp(dt, 0.001, 1 / 24));
		this.back.draw(this.w, this.h, this.haze);
		this.front.draw(this.w, this.h, this.haze);
		// Slow machine: fewer flakes rather than a slideshow.
		this.slow += (dt - this.slow) * 0.03;
		if (this.slow > 1 / 36 && dt < 0.2 && this.quality > 0.35) { this.quality *= 0.85; this.slow = 1 / 60; }
	}
}
