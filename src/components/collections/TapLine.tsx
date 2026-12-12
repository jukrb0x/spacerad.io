import "./TapLine.scss";
import {
    type ComponentType,
    type CSSProperties,
    type PointerEvent as ReactPointerEvent,
    useCallback,
    useEffect,
    useEffectEvent,
    useLayoutEffect,
    useRef,
    useState,
} from "react";
import type { UILanguage } from "../../i18n/language";
import type { PubEngine } from "../../lib/pub/scene/PubEngine";
import type { TapNotify, TapScene } from "../../lib/pub/scene/TapScene";
import { createTapAudio } from "../../lib/pub/TapAudio";
import type { PubDrink } from "../../lib/pub/types";
import PubChoices, { ScrollHint } from "./PubChoices";

type Phase = "choose" | "size" | "ready" | "pouring" | "served" | "drinking";
type Panel = "info" | "options" | "filter";
type Glass = { slot: number; size: number; volume: number };
type Props = {
    engine: PubEngine;
    drinks: PubDrink[];
    language: UILanguage;
    session: { stats: number[]; sound: boolean };
    sourceNote: string;
    notes: ComponentType<{ id: string; title: string }>;
    onExit: (input: "keyboard" | "pointer") => void;
};
const colors = ["#f79ac1", "#6cedd8", "#a58aff"];
const marks = [
    "M12 21 3.5 12.3C-2 5 7.5 0 12 6.5 16.5 0 26 5 20.5 12.3Z",
    "M14 1 2.8 13.1H11L8.8 23 21.4 10.9H13.1Z",
    "M1.5 12C6 1.4 18 1.4 22.5 12 18 22.6 6 22.6 1.5 12ZM7 12A5 5 0 1 0 17 12A5 5 0 0 0 7 12",
];
const effects = [[1], [0, 2], [0], [1, 2], [2], [0, 1]];
const sizes = [0.5, 1];
const fact = (d: PubDrink, key: string) => d.facts.find((f) => f.label.en.toLowerCase() === key)?.value;
type Increase = { k: number; old: number; now: number };
function Stat({ k, full = false }: { k: number; full?: boolean }) {
    return (
        <i data-max={full} style={{ color: colors[k] }}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
                <path fill="currentColor" fillRule="evenodd" d={marks[k]} />
            </svg>
        </i>
    );
}

function positionControls(root: HTMLElement, scene: TapScene, slot: number, frame: Parameters<TapNotify>) {
    const [xy, outlet, glass, pair, mode] = frame;
    const gap = Math.abs(xy[1][0] - xy[0][0]);
    const point = (el: HTMLElement, x: number, y: number) => {
        el.style.left = `${x}px`;
        el.style.top = `${y}px`;
    };
    const marker = root.querySelector<HTMLElement>(".tap-marker");
    if (marker) point(marker, xy[slot][0], xy[slot][1] - gap * 0.31 - 9);
    const pickup = root.querySelector<HTMLElement>(".pickup");
    if (pickup) point(pickup, ...scene.savedPosition());
    root.querySelectorAll<HTMLElement>(".hot button").forEach((el, i) => {
        point(el, ...xy[i]);
        el.style.setProperty("--hit", `${Math.max(44, Math.min(gap * 0.91, 146))}px`);
        el.style.setProperty("--reach", `${Math.max(44, Math.abs(outlet[1] - xy[slot][1]) * 2 + 18)}px`);
        el.style.setProperty("--ring", `${gap * 0.6}px`);
    });
    root.querySelectorAll<HTMLElement>(".cup").forEach((el, i) => {
        const [[x, y], [, foot]] = pair[i];
        point(el, x, y - 18);
        el.style.height = `${foot - y + 88}px`;
        el.style.width = `${Math.min(innerWidth * 0.46, Math.abs(pair[1][0][0] - pair[0][0][0]) * 0.96)}px`;
    });
    const cue = root.querySelector<HTMLElement>(".cue");
    const use = root.querySelector<HTMLElement>(".use");
    if (!cue || !use) return;
    cue.hidden = use.hidden = mode !== root.dataset.stage;
    if (use.hidden) return;
    const [[x, y], [, base]] = glass,
        h = base - y,
        cy = (base + y) / 2;
    const radius = h * 0.29;
    const top = mode === "served" ? y : Math.min(y, outlet[1]);
    point(cue, x, (top + base) / 2);
    cue.style.width = `${Math.max(60, radius * 2.4)}px`;
    cue.style.height = `${base - top + 15}px`;
    const w = use.offsetWidth,
        side = x + radius + 15,
        left = x - radius - 15 - w;
    point(use, side + w < innerWidth - 14 ? side : left > 14 ? left : x - w * 0.5, side + w < innerWidth - 14 || left > 14 ? cy : base + 38);
}

export default function TapLine({ engine, drinks, session, language, sourceNote, notes: Notes, onExit }: Props) {
    const root = useRef<HTMLElement>(null);
    const scene = useRef<TapScene | null>(null);
    const frame = useRef<Parameters<TapNotify> | null>(null);
    const dialog = useRef<HTMLDialogElement>(null);
    const owner = useRef<string | number | null>(null);
    const parked = useRef<number | null>(null);
    const wheel = useRef(-Infinity);
    const [audio] = useState(() => createTapAudio(session));
    const [sound, setSound] = useState(session.sound);
    const [touch, setTouch] = useState(() => matchMedia("(pointer: coarse)").matches);
    const [slot, setSlot] = useState(0);
    const [phase, setPhase] = useState<Phase>("choose");
    const [size, setSize] = useState(1);
    const [preview, setPreview] = useState<number | null>(null);
    const [volume, setVolume] = useState(0);
    const [saved, setSaved] = useState<Glass | null>(null);
    const [quality, setQuality] = useState("");
    const [reward, setReward] = useState<Increase[] | null>(null);
    const [panel, setPanel] = useState<Panel | null>(null);
    const [query, setQuery] = useState("");
    const [sort, setSort] = useState("default");
    const drink = drinks[slot];
    const t = (en: string, zh: string) => (language === "zh" ? zh : en);
    const describe = (d: PubDrink) => [d.maker, fact(d, "style")?.[language], fact(d, "abv")?.[language]].filter(Boolean).join(" · ");
    const statNames = [t("Health", "生命"), t("Stamina", "体力"), t("Focus", "专注")];
    const choosing = phase === "choose",
        served = phase === "served",
        ready = phase === "ready",
        sizing = phase === "size";
    const busy = phase === "pouring" || phase === "drinking";
    const verdict: Record<string, string> = {
        short: t("Too little", "酒量偏少"),
        perfect: t("Perfect pour", "完美出酒"),
        foam: t("Too much foam", "泡沫过多"),
        plain: t("Pour stopped", "打酒中断"),
    };

    const onFrame = useEffectEvent((...points: Parameters<TapNotify>) => {
        frame.current = points;
        if (root.current && scene.current) positionControls(root.current, scene.current, slot, points);
    });
    useLayoutEffect(() => {
        const controller = new AbortController(),
            signal = controller.signal;
        const game = engine.enterTapLine(onFrame);
        scene.current = game;
        function cleanup() {
            if (signal.aborted) return;
            controller.abort();
            scene.current = null;
            frame.current = null;
            audio.dispose();
            engine.exitTapLine();
        }
        document.addEventListener("astro:before-swap", cleanup, { once: true, signal });
        return cleanup;
    }, [engine, audio]);
    useLayoutEffect(() => {
        if (root.current && scene.current && frame.current) positionControls(root.current, scene.current, slot, frame.current);
    });
    useLayoutEffect(() => {
        scene.current?.highlight(preview ?? 0);
    }, [preview]);
    useEffect(() => {
        if (!panel) return;
        const el = dialog.current;
        el?.showModal();
        if (panel === "filter") el?.querySelector("input")?.focus();
        return () => el?.close();
    }, [panel]);
    useEffect(() => {
        if (!quality) return;
        const id = window.setTimeout(() => setQuality(""), 2500);
        return () => clearTimeout(id);
    }, [quality]);
    useEffect(() => {
        if (!reward) return;
        const id = window.setTimeout(() => setReward(null), 5250);
        return () => clearTimeout(id);
    }, [reward]);

    function select(i: number) {
        if (!choosing || i < 0 || i >= drinks.length || i === slot) return;
        setSlot(i);
        scene.current?.move(i);
        audio.ping(435, 0.065, 0.014);
    }
    function stage(next: "choose" | "size" | "ready", value = size) {
        setPhase(next);
        setQuality("");
        setPreview(null);
        parked.current = null;
        scene.current?.stage(next, value);
    }
    function confirmBeer() {
        setReward(null);
        audio.ping(570, 0.12);
        stage("size");
    }
    function chooseSize(value: number) {
        parked.current = Number(root.current?.querySelector<HTMLElement>(".cup:hover")?.dataset.size) || null;
        setPreview(null);
        if (size !== value) audio.ping(470, 0.08, 0.022);
        setSize(value);
        if (document.activeElement?.matches(".cup"))
            root.current?.querySelector<HTMLElement>(`[data-size="${value}"]`)?.focus({ preventScroll: true });
    }
    function confirmSize(value: number) {
        if (saved) {
            scene.current?.clearSaved();
            setSaved(null);
        }
        setSize(value);
        setVolume(0);
        audio.ping(605, 0.13);
        stage("ready", value);
    }
    function back(input: "pointer" | "keyboard") {
        if (choosing) {
            onExit(input);
            return;
        }
        if (ready) {
            stage("size");
            return;
        }
        if (served) {
            scene.current?.saveGlass();
            setSaved({ slot, size, volume });
        }
        if (!busy) stage("choose");
    }
    function restore() {
        if (!saved || !choosing) return;
        select(saved.slot);
        setSize(saved.size);
        setVolume(saved.volume);
        setSaved(null);
        setPhase("served");
        scene.current?.restoreGlass();
    }
    function discard() {
        if (!served) return;
        setVolume(0);
        stage("ready");
    }
    const release = useCallback(
        (id: number | string | null, cancel = false) => {
            if (id === null || owner.current !== id) return;
            owner.current = null;
            audio.stop();
            scene.current?.closeValve(cancel);
        },
        [audio],
    );
    function pour(id: number | string) {
        const game = scene.current;
        if (!ready || !game || owner.current !== null) return;
        owner.current = id;
        audio.ping(295, 0.085);
        audio.pour(size);
        setPhase("pouring");
        game.start(
            "hold",
            (result, amount) => {
                owner.current = null;
                audio.stop();
                setVolume(amount ?? 0);
                setQuality(result ?? "");
                setPhase(result === "empty" ? "ready" : "served");
                audio.verdict(result ?? "");
            },
            () => {
                owner.current = null;
                audio.stop();
            },
        );
    }
    function drinkGlass() {
        if (!served || !scene.current) return;
        setQuality("");
        setPhase("drinking");
        audio.ping(165, 0.23, 0.021);
        scene.current.start(
            "drink",
            () => {
                const list = effects[slot];
                const changes = list
                    .map((k, j) => {
                        const old = session.stats[k];
                        const now = Math.min(100, old + Math.round(volume * (list.length === 1 ? 20 : j ? 8 : 12)));
                        session.stats[k] = now;
                        return { k, old, now };
                    })
                    .filter((c) => c.old !== c.now);
                setReward(changes);
                setPhase("choose");
                audio.ping(659, 0.38, 0.047);
                audio.ping(988, 0.55, 0.035, 0.073);
            },
            () => {},
        );
    }
    function toggleSound() {
        audio.toggle();
        setSound(session.sound);
    }
    const onKey = useEffectEvent((e: KeyboardEvent) => {
        if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.isComposing || panel || document.querySelector("dialog[open]")) return;
        const target = e.target instanceof HTMLElement ? e.target : null;
        if (target && target !== document.body && !root.current?.contains(target) && !target.matches("#main-content,.beer-pub__station")) return;
        const k = e.key.toLowerCase();
        setTouch(false);
        if (k === "tab") {
            setPreview(null);
            return;
        }
        if (k === "escape") {
            e.preventDefault();
            if (!e.repeat) {
                if (phase === "pouring") release(owner.current, true);
                else back("keyboard");
            }
            return;
        }
        if (busy || e.repeat) return;
        audio.unlock();
        if (k === "x" && served) discard();
        else if (k === "r" && saved && choosing) restore();
        else if (k === "m") toggleSound();
        else if (k === "i" && choosing) setPanel("info");
        else if ((k === "f" || k === "/") && choosing) setPanel("filter");
        else if (["w", "a", "s", "d", "arrowup", "arrowdown", "arrowleft", "arrowright"].includes(k)) {
            const prev = ["w", "a", "arrowup", "arrowleft"].includes(k);
            if (sizing) chooseSize(prev ? 0.5 : 1);
            else if (choosing) select(slot + (prev ? -1 : 1));
        } else if (k === "e" || ((k === "enter" || k === " ") && !target?.closest("nav,.tap-head,.pickup,.cup"))) {
            if (choosing) confirmBeer();
            else if (sizing) confirmSize(size);
            else if (ready) pour(e.code);
            else if (served) drinkGlass();
        } else return;
        e.preventDefault();
    });
    const scroll = useEffectEvent((event: WheelEvent) => {
        if (!choosing || panel || !event.deltaY || event.ctrlKey) return;
        event.preventDefault();
        const now = performance.now();
        if (now - wheel.current < 140 || Math.abs(event.deltaY) < 3) return;
        wheel.current = now;
        select(slot + Math.sign(event.deltaY));
    });
    useEffect(() => {
        const ac = new AbortController(),
            signal = ac.signal;
        const cancel = () => {
            setPreview(null);
            release(owner.current, true);
        };
        document.addEventListener("keydown", (e) => onKey(e), { signal });
        document.addEventListener("keyup", (e) => release(e.code), { signal });
        document.addEventListener("pointerup", (e) => release(e.pointerId), { signal, capture: true });
        document.addEventListener("pointercancel", (e) => release(e.pointerId, true), { signal, capture: true });
        document.addEventListener("lostpointercapture", (e) => release(e.pointerId, true), { signal });
        window.addEventListener("blur", cancel, { signal });
        document.addEventListener(
            "visibilitychange",
            () => {
                if (document.hidden) cancel();
            },
            { signal },
        );
        root.current?.addEventListener("wheel", (e) => scroll(e), { passive: false, signal });
        return () => ac.abort();
    }, [release]);
    const useGlass = {
        onPointerDown: (e: ReactPointerEvent<HTMLButtonElement>) => {
            if (!ready || !e.isPrimary || e.button !== 0) return;
            e.preventDefault();
            root.current?.setPointerCapture(e.pointerId);
            pour(e.pointerId);
        },
        onClick: () => {
            if (served) drinkGlass();
        },
        onContextMenu: (e: React.MouseEvent) => e.preventDefault(),
    };
    function fx(i: number) {
        return (
            <span className="fx" role="img" aria-label={effects[i].map((k) => statNames[k]).join(", ")}>
                {effects[i].map((k) => (
                    <Stat k={k} key={k} full={session.stats[k] >= 100} />
                ))}
            </span>
        );
    }
    const matches = drinks
        .map((d, i) => ({ d, i }))
        .filter(({ d }) => `${d.title} ${describe(d)}`.toLowerCase().includes(query.trim().toLowerCase()));
    if (sort === "name") matches.sort((a, b) => a.d.title.localeCompare(b.d.title));
    if (sort === "abv") matches.sort((a, b) => Number.parseFloat(fact(a.d, "abv")?.en ?? "0") - Number.parseFloat(fact(b.d, "abv")?.en ?? "0"));
    const action = served ? t("Drink", "喝酒") : t("Hold to pour", "按住打酒");
    const details = t("Details", "详情"),
        options = t("Options", "选项"),
        stationName = t("Tap Line", "生啤酒头");

    return (
        <section
            ref={root}
            aria-label={stationName}
            className="pub-menu tap-line"
            data-stage={phase}
            data-quality={quality || undefined}
            data-input={touch ? "touch" : "keys"}
            onPointerDownCapture={(e) => {
                if (e.isPrimary) {
                    audio.unlock();
                    setTouch(e.pointerType === "touch");
                }
            }}
            onPointerMove={(e) => {
                if (touch && e.pointerType === "mouse") setTouch(false);
            }}
        >
            {choosing && (
                <>
                    <div className="tap-head">
                        <h2 id="pub-station-heading">
                            <button type="button" aria-keyshortcuts="Escape" onClick={() => back("pointer")}>
                                <svg aria-hidden="true" width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2">
                                    <path d="M14 8H2M8 2L2 8L8 14" />
                                </svg>
                                {stationName}
                            </button>
                        </h2>
                        <button type="button" aria-label={options} onClick={() => setPanel("options")}>
                            <svg aria-hidden="true" viewBox="0 0 20 20" width="18" height="18" fill="currentColor">
                                <path d="M4 3H8V17H4ZM12 3H16V17H12Z" />
                            </svg>
                        </button>
                    </div>
                    <PubChoices
                        label={t("Drinks in this station", "此区域的酒款")}
                        drinks={drinks}
                        touch={touch}
                        slot={slot}
                        fx={fx}
                        select={select}
                        confirm={confirmBeer}
                    />
                    {saved && (
                        <button type="button" className="pickup" onClick={restore}>
                            <strong className="ink">{t("Pick up", "拿起")}</strong>
                            {!touch && <kbd>R</kbd>}
                        </button>
                    )}
                </>
            )}
            {sizing &&
                sizes.map((v, i) => (
                    <button
                        type="button"
                        className="cup"
                        key={v}
                        data-size={v}
                        aria-pressed={!touch && size === v}
                        data-arrow={!touch && !preview && size === v}
                        data-lit={touch || (preview ?? size) === v}
                        onPointerMove={(e) => {
                            if (e.pointerType === "mouse" && !e.buttons && parked.current !== v) setPreview(v);
                        }}
                        onPointerLeave={() => {
                            if (parked.current === v) parked.current = null;
                            if (preview === v) setPreview(null);
                        }}
                        onFocus={(e) => {
                            if (e.currentTarget.matches(":focus-visible")) chooseSize(v);
                        }}
                        onClick={() => confirmSize(v)}
                    >
                        <span className="ink">{i ? t("Pint", "一品脱") : t("Half pint", "半品脱")}</span>
                        <small>{568 * v} mL</small>
                    </button>
                ))}
            {(ready || served || phase === "pouring") && <div className="tap-marker" />}
            {(ready || served) && (
                <>
                    <button type="button" className="cue" tabIndex={-1} aria-label={action} {...useGlass} />
                    <button type="button" className="use" {...useGlass}>
                        {!touch && <kbd>E</kbd>}
                        <strong>{action}</strong>
                    </button>
                </>
            )}
            {(choosing || served) && (
                <article className="label" aria-live="polite">
                    <div className="title">
                        <h3>{drink.title}</h3>
                        {served && fx(slot)}
                    </div>
                    <p className="meta">{describe(drink)}</p>
                    <p className="summary">{drink.summary[language]}</p>
                </article>
            )}
            {!busy && (
                <nav aria-label={t("Controls", "操作")}>
                    {choosing && !touch && <ScrollHint label={t("Scroll", "滚动")} />}
                    {!touch && (sizing || choosing) && (
                        <span className="keys">
                            <b>{sizing ? t("Size", "杯型") : t("Browse", "选酒")}</b>
                            <kbd>{sizing ? "A" : "W"}</kbd>
                            <kbd>{sizing ? "D" : "S"}</kbd>
                        </span>
                    )}
                    {sizing && !touch && (
                        <button type="button" onClick={() => confirmSize(size)}>
                            <b>{t("Select", "确认")}</b>
                            <kbd>E</kbd>
                        </button>
                    )}
                    {choosing && (
                        <button type="button" onClick={() => setPanel("info")}>
                            <b>{details}</b>
                            <kbd>{touch ? "i" : "I"}</kbd>
                        </button>
                    )}
                    {served && (
                        <button type="button" className="discard" onClick={discard}>
                            <b>{t("Pour out", "倒掉")}</b>
                            <kbd>
                                {touch ? (
                                    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                                        <path d="M4 8l7-5 8 9-8 6zM17 17v2m4-4v2" />
                                    </svg>
                                ) : (
                                    "X"
                                )}
                            </kbd>
                        </button>
                    )}
                    {!choosing && (
                        <button type="button" className="back" onClick={() => back("pointer")}>
                            <b>{served ? t("Put down", "放下") : t("Back", "返回")}</b>
                            <kbd>{touch ? "←" : "Esc"}</kbd>
                        </button>
                    )}
                </nav>
            )}
            {phase === "pouring" && <div className="hint ink">{t("Release just before the foam reaches the rim", "泡沫快到杯口时松开")}</div>}
            {served && quality && <output className="result ink">{verdict[quality]}</output>}
            {reward && (
                <>
                    <div className="flare" />
                    <output
                        className="gain-hud"
                        aria-label={reward.map((c) => `${statNames[c.k]} +${c.now - c.old}`).join(", ") || t("Full", "已满")}
                    >
                        {reward.map(({ k, now, old }) => (
                            <div key={k} style={{ color: colors[k] }}>
                                <Stat k={k} />
                                <span>
                                    <b style={{ "--old": `${old}%`, width: `${now}%` } as CSSProperties} />
                                    <em style={{ width: `${old}%` }} />
                                </span>
                            </div>
                        ))}
                    </output>
                </>
            )}
            {panel && (
                <dialog
                    ref={dialog}
                    aria-label={panel === "info" ? details : options}
                    onCancel={() => setPanel(null)}
                    onPointerDown={(e) => {
                        if (e.target === dialog.current) setPanel(null);
                    }}
                >
                    <section>
                        {panel === "info" && (
                            <>
                                <h2>{drink.title}</h2>
                                <strong>{describe(drink)}</strong>
                                <p>{t("Serve · Draught", "供应方式 · 生啤")}</p>
                                <p>{drink.summary[language]}</p>
                                <Notes id={drink.id} title={t("My tasting notes", "我的品饮笔记")} />
                                <small>{sourceNote}</small>
                                {drink.sources.map((s) => (
                                    <a key={s.url} target="_blank" href={s.url} rel="noreferrer">
                                        {s.label[language]}
                                    </a>
                                ))}
                            </>
                        )}
                        {panel === "options" && (
                            <>
                                <h2>{options}</h2>
                                <button type="button" onClick={() => setPanel("filter")}>
                                    {t("Search & sort", "搜索与排序")}
                                </button>
                                <button type="button" onClick={toggleSound}>
                                    {t("Sound", "声音")}
                                    <span>{sound ? t("On", "开") : t("Off", "关")}</span>
                                </button>
                            </>
                        )}
                        {panel === "filter" && (
                            <>
                                <div className="search">
                                    <input
                                        type="search"
                                        aria-label={t("Search", "搜索")}
                                        placeholder={t("Beer, brewery or style", "酒名、酒厂或风格")}
                                        value={query}
                                        onChange={(e) => setQuery(e.target.value)}
                                        onKeyDown={(e) => {
                                            if (e.key === "Enter" && !e.nativeEvent.isComposing && matches.length) {
                                                select(matches[0].i);
                                                setPanel(null);
                                            }
                                        }}
                                    />
                                    <select aria-label={t("Sort", "排序")} value={sort} onChange={(e) => setSort(e.target.value)}>
                                        <option value="default">{t("Tap order", "酒头顺序")}</option>
                                        <option value="name">{t("Name", "酒名")}</option>
                                        <option value="abv">{t("ABV", "酒精度")}</option>
                                    </select>
                                </div>
                                {matches.map(({ d, i }) => (
                                    <button
                                        key={d.id}
                                        type="button"
                                        aria-current={i === slot}
                                        onClick={() => {
                                            select(i);
                                            setPanel(null);
                                        }}
                                    >
                                        {fx(i)}
                                        {d.title}
                                    </button>
                                ))}
                                {!matches.length && <p>{t("No matches", "没有匹配酒款")}</p>}
                            </>
                        )}
                        <button type="button" onClick={() => setPanel(null)}>
                            {t("Back", "返回")}
                        </button>
                    </section>
                </dialog>
            )}
        </section>
    );
}
