export function createTapAudio(session: { sound: boolean }) {
    let audio = session.sound;
    let ac: AudioContext | undefined;
    let mix: GainNode | undefined;
    let soundSource: { src: AudioBufferSourceNode; fade: GainNode } | undefined;
    function audioStart() {
        if (!audio) return;
        try {
            if (!ac) {
                ac = new AudioContext();
                mix = ac.createGain();
                mix.gain.value = 0.76;
                mix.connect(ac.destination);
            }
            if (ac.state === "suspended") ac.resume().catch(() => {});
        } catch {}
    }
    function toggleSound() {
        audio = !audio;
        session.sound = audio;
        if (audio) audioStart();
        if (ac && mix) mix.gain.setTargetAtTime(audio ? 0.76 : 0, ac.currentTime, 0.012);
    }
    function ping(f: number, length = 0.12, gain = 0.04, offset = 0) {
        if (!ac || !mix || !audio) return;
        const o = ac.createOscillator(),
            g = ac.createGain(),
            s = ac.currentTime + offset;
        o.frequency.value = f;
        g.gain.value = 0;
        g.gain.setValueAtTime(0, s);
        g.gain.linearRampToValueAtTime(gain, s + 0.009);
        g.gain.exponentialRampToValueAtTime(0.0001, s + length);
        g.gain.linearRampToValueAtTime(0, s + length + 0.008);
        o.connect(g).connect(mix);
        o.start(s);
        o.stop(s + length + 0.012);
    }
    let water: AudioBuffer | undefined;
    function pourSound(size: number) {
        if (!audio || !ac || !mix) return;
        if (!water) {
            water = ac.createBuffer(1, ac.sampleRate * 5, ac.sampleRate);
            const data = water.getChannelData(0);
            for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
        }
        const src = ac.createBufferSource(),
            filter = ac.createBiquadFilter(),
            gain = ac.createGain();
        const level = gain.gain,
            onset = ac.currentTime + 0.14;
        filter.type = "bandpass";
        filter.Q.value = 1.1;
        filter.frequency.setValueAtTime(490, onset);
        filter.frequency.exponentialRampToValueAtTime(1490, onset + 3.2 * size);
        level.value = 0;
        level.setValueAtTime(0, onset);
        level.linearRampToValueAtTime(0.081, onset + 0.16);
        level.linearRampToValueAtTime(0.058, onset + 0.71);
        src.buffer = water;
        src.loop = true;
        const fade = ac.createGain();
        src.connect(filter).connect(gain).connect(fade).connect(mix);
        src.start(onset);
        soundSource = { src, fade };
    }

    function stopPour() {
        if (ac && soundSource) {
            const { src, fade } = soundSource,
                now = ac.currentTime;
            fade.gain.setValueAtTime(1, now);
            fade.gain.linearRampToValueAtTime(0, now + 0.075);
            src.stop(now + 0.09);
            soundSource = undefined;
        }
    }

    function verdict(quality: string) {
        if (quality === "perfect") {
            ping(740, 0.22, 0.03);
            ping(1109, 0.48, 0.03, 0.075);
            ping(1480, 0.52, 0.017, 0.115);
        } else if (quality === "short") {
            ping(440, 0.18, 0.03);
            ping(330, 0.34, 0.025, 0.092);
        } else if (quality === "foam") {
            ping(260, 0.22, 0.032);
            ping(175, 0.35, 0.025, 0.095);
        }

        if (quality !== "empty") ping(286, 0.14, 0.019, 0.02);
    }
    function dispose() {
        stopPour();
        void ac?.close();
        ac = undefined;
        mix = undefined;
        water = undefined;
    }
    return { unlock: audioStart, toggle: toggleSound, ping, pour: pourSound, stop: stopPour, verdict, dispose };
}
