/* MIT License or Apache-2.0. Copyright (c) 2026 Slewbox contributors. Derived from slewbox. */

export const RATE = 48000;
const TAU = 6.2831853071795864769;
const TABLE_SIZE = 2048;
const MASK = TABLE_SIZE - 1;
const VOICES = 16;
const GRAINS = 24;
const OFF = 0, ATTACK = 1, DECAY = 2, SUSTAIN = 3, RELEASE = 4;

const ENGINES = ["saw", "granular", "fm", "sub"];
const PARAMS = Object.freeze({
    cutoffHz: [20, 12000],
    resonance: [0, 0.98],
    attackSec: [0, 5],
    decaySec: [0, 5],
    sustain: [0, 1],
    releaseSec: [0, 10],
    detuneCents: [0, 100],
    fmRatio: [0.125, 16],
    fmIndex: [0, 20],
    grainSizeMs: [8, 200],
    grainDensity: [1, 100],
    drive: [0.1, 12],
    gain: [0, 1],
});
const KEYS = Object.keys(PARAMS);
const VALUES = {
    saw: [3600, 0.28, 0.012, 0.18, 0.65, 0.22, 9, 2, 3, 75, 32, 1.2, 0.65],
    granular: [6200, 0.22, 0.08, 0.30, 0.76, 0.42, 31, 2, 3, 95, 45, 1.25, 0.75],
    fm: [9200, 0.12, 0.003, 0.69, 0.17, 0.45, 0, 2.01, 4.6, 75, 32, 1.0, 0.55],
    sub: [370, 0.25, 0.008, 0.19, 0.77, 0.18, 0, 2, 3, 75, 32, 1.35, 0.66],
};

export function preset(engine) {
    const values = VALUES[engine];
    if (!values) throw new Error("Unknown engine: " + engine);
    const patch = { engine };
    KEYS.forEach((key, i) => { patch[key] = values[i]; });
    return patch;
}

export function validatePatch(input) {
    if (input === null || typeof input !== "object" || Array.isArray(input))
        throw new Error("Patch must be a JSON object");
    const patch = preset("saw");
    for (const [key, value] of Object.entries(input)) {
        if (key === "engine") {
            if (!ENGINES.includes(value)) throw new Error("Unknown engine");
        } else {
            if (!Object.hasOwn(PARAMS, key)) throw new Error("Unknown patch field: " + key);
            const [min, max] = PARAMS[key];
            if (!Number.isFinite(value) || value < min || value > max)
                throw new Error("Patch field out of range: " + key);
        }
        patch[key] = value;
    }
    return patch;
}

const frameAt = seconds => Math.floor(seconds * RATE + 0.5);
const wrap = x => x - Math.floor(x);
function polyBlep(phase, step) {
    if (phase < step) {
        const x = phase / step;
        return x + x - x * x - 1;
    }
    if (phase > 1 - step) {
        const x = (phase - 1) / step;
        return x * x + x + x + 1;
    }
    return 0;
}
const saw = (phase, step) => 2 * phase - 1 - polyBlep(phase, step);

class Envelope {
    stage = OFF;
    remaining = 0;
    value = 0;

    begin(p) { this.value = 0; this.stage = ATTACK; this.remaining = frameAt(p.attackSec); }
    stop(p) {
        this.remaining = frameAt(p.releaseSec);
        this.stage = this.remaining ? RELEASE : OFF;
        if (this.stage === OFF) this.value = 0;
    }

    tick(p) {
        for (;;) {
            if (this.stage === OFF) return 0;
            if (this.stage === SUSTAIN) return this.value = p.sustain;
            const target = this.stage === ATTACK ? 1 : this.stage === DECAY ? p.sustain : 0;
            if (this.remaining) {
                this.value += (target - this.value) / this.remaining;
                --this.remaining;
                if (this.stage === RELEASE && !this.remaining) this.stage = OFF;
                return this.value;
            }
            this.value = target;
            if (this.stage === ATTACK) {
                this.stage = DECAY;
                this.remaining = frameAt(p.decaySec);
            } else {
                this.stage = SUSTAIN;
            }
        }
    }
}

class Filter {
    low = 0;
    band = 0;
    previous = 0;

    reset() { this.low = this.band = this.previous = 0; }

    step(input, frequency, damping) {
        this.low += frequency * this.band;
        this.band += frequency * (input - this.low - damping * this.band);
        return this.low;
    }

    tick(input, frequency, damping) {
        const midway = this.step((this.previous + input) * 0.5, frequency, damping);
        this.previous = input;
        return (midway + this.step(input, frequency, damping)) * 0.5;
    }
}

class Voice {
    env = new Envelope();
    left = new Filter();
    right = new Filter();
    grains = Array.from({ length: GRAINS }, () => ({ phase: 0, step: 0, pan: 0, age: 0, length: 0 }));
    id = 0;
    order = 0;
    rng = 0;
    velocity = 0;
    step = 0;
    pitch = -1;
    a = 0;
    b = 0;
    sub = 0;
    fm = 0;
    fmDepth = 0;
    untilGrain = 0;
    grainL = 0;
    grainR = 0;

    resetGrains() {
        this.untilGrain = 0;
        for (let i = 0; i < GRAINS; ++i) this.grains[i].length = 0;
    }

    random() {
        this.rng ^= this.rng << 13;
        this.rng ^= this.rng >>> 17;
        this.rng ^= this.rng << 5;
        return (this.rng >>> 0) / 4294967296;
    }
}

function lookup(table, phase) {
    const index = phase * TABLE_SIZE;
    const i = Math.floor(index);
    const first = table[i & MASK];
    return first + (table[(i + 1) & MASK] - first) * (index - i);
}

class Synth {
    voices = Array.from({ length: VOICES }, () => new Voice());
    table = new Float64Array(TABLE_SIZE);
    window = new Float64Array(TABLE_SIZE);
    order = 0;
    left = 0;
    right = 0;

    constructor(patch) {
        for (let i = 0; i < TABLE_SIZE; ++i) {
            const angle = TAU * i / TABLE_SIZE;
            this.table[i] = 0.74 * Math.sin(angle) + 0.18 * Math.sin(angle * 2) + 0.08 * Math.sin(angle * 3);
            this.window[i] = 0.5 - 0.5 * Math.cos(angle);
        }
        this.setPatch(patch);
    }

    setPatch(p) {
        if (this.patch && p.engine !== this.patch.engine)
            for (let i = 0; i < VOICES; ++i) this.voices[i].resetGrains();
        this.patch = p;
        this.coefficient = 2 * Math.sin(TAU * p.cutoffHz / (4 * RATE));
        this.damping = 1.6 - 1.5 * p.resonance;
        this.detune = Math.pow(2, p.detuneCents / 1200);
        this.grainFrames = frameAt(p.grainSizeMs / 1000);
        this.grainPeriod = RATE / p.grainDensity;
        this.grainGain = 1.5 / Math.sqrt(Math.max(1, this.grainFrames / this.grainPeriod));
    }

    noteOn(pitch, id, velocity) {
        let v = this.voices[0];
        for (let i = 0; i < VOICES; ++i) {
            const candidate = this.voices[i];
            if (candidate.env.stage === OFF) { v = candidate; break; }
            if (candidate.order < v.order) v = candidate;
        }
        v.id = id;
        v.order = ++this.order;
        v.rng = 0x9e3779b9 ^ Math.imul(pitch + 1, 0x85ebca6b);
        v.velocity = velocity;
        v.step = 440 * Math.pow(2, (pitch - 69) / 12) / RATE;
        v.pitch = pitch;
        v.a = v.b = v.sub = v.fm = 0;
        v.fmDepth = 1;
        v.env.begin(this.patch);
        v.left.reset();
        v.right.reset();
        v.resetGrains();
    }

    noteOff(id) {
        for (let i = 0; i < VOICES; ++i) {
            const v = this.voices[i];
            if (v.id === id && v.env.stage !== OFF && v.env.stage !== RELEASE)
                v.env.stop(this.patch);
        }
    }

    noteOffPitch(pitch) {
        for (let i = 0; i < VOICES; ++i) {
            const v = this.voices[i];
            if (v.pitch === pitch && v.env.stage !== OFF && v.env.stage !== RELEASE)
                v.env.stop(this.patch);
        }
    }

    silence() {
        for (let i = 0; i < VOICES; ++i) {
            const v = this.voices[i];
            v.env.stage = OFF;
            v.env.value = 0;
            v.env.remaining = 0;
        }
    }

    granular(v) {
        if (v.untilGrain <= 0) {
            for (let i = 0; i < GRAINS; ++i) {
                const g = v.grains[i];
                if (g.length) continue;
                g.phase = v.random();
                g.step = v.step * Math.pow(this.detune, 2 * v.random() - 1);
                g.pan = v.random();
                g.age = 0;
                g.length = this.grainFrames;
                break;
            }
            v.untilGrain += this.grainPeriod;
        }
        --v.untilGrain;
        let l = 0, r = 0;
        for (let i = 0; i < GRAINS; ++i) {
            const g = v.grains[i];
            if (!g.length) continue;
            const sample = lookup(this.table, g.phase) * lookup(this.window, g.age / g.length);
            l += sample * (1 - g.pan);
            r += sample * g.pan;
            g.phase = wrap(g.phase + g.step);
            if (++g.age === g.length) g.length = 0;
        }
        v.grainL = l * this.grainGain;
        v.grainR = r * this.grainGain;
    }

    tick() {
        const p = this.patch;
        let mixL = 0, mixR = 0;
        for (let i = 0; i < VOICES; ++i) {
            const v = this.voices[i];
            if (v.env.stage === OFF) continue;
            const level = v.env.tick(p) * v.velocity;
            if (v.env.stage === OFF) continue;
            let l = 0, r = 0;
            switch (p.engine) {
                case "saw": {
                    const stepA = v.step / this.detune, stepB = v.step * this.detune;
                    const a = saw(v.a, stepA), b = saw(v.b, stepB);
                    const sub = 0.22 * Math.sin(TAU * v.sub);
                    l = 0.57 * a + 0.21 * b + sub;
                    r = 0.21 * a + 0.57 * b + sub;
                    v.a = wrap(v.a + stepA); v.b = wrap(v.b + stepB);
                    v.sub = wrap(v.sub + 0.5 * v.step);
                    break;
                }
                case "granular":
                    this.granular(v);
                    l = v.grainL; r = v.grainR;
                    break;
                case "fm":
                    l = r = Math.sin(TAU * v.a + p.fmIndex * v.fmDepth * Math.sin(TAU * v.fm));
                    v.a = wrap(v.a + v.step);
                    v.fm = wrap(v.fm + v.step * p.fmRatio);
                    v.fmDepth *= 0.99986;
                    break;
                case "sub":
                    l = r = 0.83 * Math.sin(TAU * v.sub) + 0.17 * saw(v.a, v.step);
                    v.a = wrap(v.a + v.step);
                    v.sub = wrap(v.sub + 0.5 * v.step);
                    break;
            }
            mixL += Math.tanh(v.left.tick(l, this.coefficient, this.damping) * p.drive) * level;
            mixR += Math.tanh(v.right.tick(r, this.coefficient, this.damping) * p.drive) * level;
        }
        this.left = 0.97 * Math.tanh(mixL * p.gain);
        this.right = 0.97 * Math.tanh(mixR * p.gain);
    }
}

if (typeof registerProcessor === "function") {
    class SlewboxProcessor extends AudioWorkletProcessor {
        constructor(options) {
            super();
            if (sampleRate !== RATE) throw new Error("Slewbox requires a 48 kHz AudioContext");
            const configuration = options?.processorOptions || {};
            this.synth = new Synth(validatePatch(configuration.patch ?? preset("saw")));
            this.events = configuration.events || [];
            this.frame = 0;
            this.eventIndex = 0;
            this.disposed = false;
            this.port.onmessage = ({ data }) => {
                if (data.type === "patch") this.synth.setPatch(data.patch);
                if (data.type === "on") this.synth.noteOn(data.pitch, data.id, data.velocity);
                if (data.type === "off") {
                    if (data.pitch !== undefined) this.synth.noteOffPitch(data.pitch);
                    else this.synth.noteOff(data.id);
                }
                if (data.type === "dispose") {
                    this.synth.silence();
                    this.disposed = true;
                }
            };
        }

        process(_inputs, outputs) {
            if (this.disposed) return false;
            const left = outputs[0][0], right = outputs[0][1];
            if (!left || !right) return true;
            const synth = this.synth;
            const events = this.events;
            let event = this.eventIndex, frame = this.frame;
            for (let i = 0; i < left.length; ++i, ++frame) {
                while (event < events.length && events[event].frame <= frame) {
                    const e = events[event++];
                    if (e.on) synth.noteOn(e.pitch, e.id, 1);
                    else synth.noteOff(e.id);
                }
                synth.tick();
                left[i] = synth.left;
                right[i] = synth.right;
            }
            this.eventIndex = event;
            this.frame = frame;
            return true;
        }
    }
    registerProcessor("slewbox", SlewboxProcessor);
}
