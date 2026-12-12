import "./BeerPubShowcase.scss";
import {
    type MouseEvent as ReactMouseEvent,
    type ReactNode,
    type PointerEvent as ReactPointerEvent,
    useEffectEvent,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import type { UILanguage } from "../../i18n/language";
import type { PubEngine } from "../../lib/pub/scene/PubEngine";
import { PUB_PAGE_SIZE, PUB_STATIONS, type PubDrink, type PubItems, type PubStationId, type PubTarget } from "../../lib/pub/types";
import TapLine from "./TapLine";

type Text = Record<UILanguage, string>;
type View = { level: "overview" } | { level: "station" | "inspect"; station: PubStationId; drinkId: string };
type Scene = { status: "loading"; progress: number } | { status: "ready" | "unavailable" };
type Sort = "default" | "name" | "abv";
type Activation = "keyboard" | "pointer";
type FocusTarget = { control: "station" | "drink"; id: string } | { control: "inspect" | "filter" };

const overview = { level: "overview" } as const;
const stationNames: Record<PubStationId, Text> = {
    tap: { en: "Tap Line", zh: "生啤酒头" },
    fridge: { en: "Bottle Cooler", zh: "啤酒冰柜" },
    board: { en: "House Board", zh: "本店酒单" },
};
const serving: Record<PubDrink["vessel"], Text> = {
    tap: { en: "Draught", zh: "生啤" },
    bottle: { en: "Bottle", zh: "瓶装" },
    can: { en: "Can", zh: "罐装" },
    glass: { en: "House pour", zh: "店内供应" },
};
const byName = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
const fact = (drink: PubDrink, name: string) => drink.facts.find(({ label }) => label.en.toLowerCase() === name)?.value;
const activation = (event: ReactMouseEvent<HTMLButtonElement>): Activation => (event.detail === 0 ? "keyboard" : "pointer");

const iconPaths = {
    back: "M11.5 7h-9m4-4-4 4 4 4",
    external: "M4 10 10 4M5 4h5v5",
    triangle: "M7 2.9 11.75 11.13h-9.5Z",
};

function PubIcon({ name }: { name: keyof typeof iconPaths }) {
    return (
        <svg
            className="beer-pub__icon"
            aria-hidden="true"
            focusable="false"
            width="14"
            height="14"
            viewBox="0 0 14 14"
            fill="none"
            stroke="currentColor"
            strokeWidth={name === "triangle" ? "2.1" : "1.75"}
            strokeLinecap="round"
            strokeLinejoin={name === "triangle" ? "miter" : "round"}
        >
            <path d={iconPaths[name]} />
        </svg>
    );
}

function indexStation(drinks: PubDrink[], sort: Sort) {
    const index = drinks.map((drink, slot) => {
        const abv = fact(drink, "abv");
        const strength = abv?.en.trim().match(/^(\d+(?:\.\d+)?)\s*%$/)?.[1];
        const style = fact(drink, "style");
        return {
            drink,
            slot,
            abv,
            style,
            strength: strength === undefined ? Infinity : Number(strength),
            search: [drink.title, drink.maker, style?.en, style?.zh, abv?.en, abv?.zh].join(" ").toLowerCase(),
        };
    });
    if (sort === "default") return index;
    return index.sort((a, b) => (sort === "abv" ? a.strength - b.strength : 0) || byName.compare(a.drink.title, b.drink.title));
}

function PubLayer({ level, children }: { level: View["level"]; children: ReactNode }) {
    const previous = useRef<ReactNode>(null);
    const [exitFinished, setExitFinished] = useState(true);

    useLayoutEffect(() => {
        if (!children) return;
        previous.current = children;
        setExitFinished(false);
    }, [children]);

    if (!children && exitFinished) return null;
    return (
        <div
            className="beer-pub__layer"
            data-layer={level}
            data-exiting={!children}
            inert={!children}
            onAnimationEnd={(event) => {
                if (children || event.target !== event.currentTarget) return;
                previous.current = null;
                setExitFinished(true);
            }}
        >
            {children || previous.current}
        </div>
    );
}

function TastingNotes({ id, title }: { id: string; title: string }) {
    const section = useRef<HTMLElement>(null);
    const host = useRef<HTMLDivElement>(null);

    useLayoutEffect(() => {
        const template = document.querySelector<HTMLTemplateElement>(`#pub-tasting-notes template[data-pub-note="${CSS.escape(id)}"]`);
        if (!template || !host.current || !section.current) return;
        host.current.replaceChildren(template.content.cloneNode(true));
        section.current.hidden = false;
    }, [id]);

    return (
        <section ref={section} hidden className="beer-pub__notes">
            <h3 className="beer-pub__label">{title}</h3>
            <div ref={host} />
        </section>
    );
}

function DrinkTitle({ drink }: { drink: PubDrink }) {
    const [titles, setTitles] = useState<{ current: PubDrink; previous: PubDrink | null }>({ current: drink, previous: null });
    if (titles.current.id !== drink.id) setTitles({ current: drink, previous: titles.current });

    return (
        <div className="beer-pub__title">
            {titles.previous && (
                <span key={titles.previous.id} className="beer-pub__title-out" aria-hidden="true">
                    {titles.previous.title}
                </span>
            )}
            <h2 id="pub-drink-title" key={drink.id} className={titles.previous ? "beer-pub__title-in" : undefined}>
                {drink.title}
            </h2>
        </div>
    );
}

function SheetHandle({ expanded, setExpanded, label }: { expanded: boolean; setExpanded: (value: boolean) => void; label: string }) {
    const start = useRef<number | null>(null);
    const dragged = useRef(false);

    function end(event: ReactPointerEvent<HTMLButtonElement>) {
        if (start.current === null) return;
        const distance = event.clientY - start.current;
        start.current = null;
        if (Math.abs(distance) < 24) return;
        dragged.current = true;
        setExpanded(distance < 0);
    }

    return (
        <button
            type="button"
            className="beer-pub__sheet-handle"
            aria-label={label}
            aria-expanded={expanded}
            aria-controls="pub-dossier-content"
            onPointerDown={(event) => {
                if (event.button !== 0 || !event.isPrimary) return;
                dragged.current = false;
                start.current = event.clientY;
                event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerUp={end}
            onLostPointerCapture={() => {
                start.current = null;
            }}
            onClick={(event) => {
                if (!dragged.current || event.detail === 0) setExpanded(!expanded);
                dragged.current = false;
            }}
        />
    );
}

export default function BeerPubShowcase({ items, sourceNote }: { items: PubItems; sourceNote: Text }) {
    const root = useRef<HTMLDivElement>(null);
    const canvas = useRef<HTMLCanvasElement>(null);
    const promptAnchor = useRef<HTMLDivElement>(null);
    const objects = useRef<HTMLElement>(null);
    const filter = useRef<HTMLInputElement>(null);
    const close = useRef<HTMLButtonElement>(null);
    const dossier = useRef<HTMLElement>(null);
    const engine = useRef<PubEngine>(null);
    const pendingFocus = useRef<FocusTarget>(null);

    const [touch, setTouch] = useState(() => matchMedia("(pointer:coarse)").matches);
    const [session] = useState(() => ({ stats: [49, 46, 62], sound: true }));
    const [view, setView] = useState<View>(overview);
    const [scene, setScene] = useState<Scene>({ status: "loading", progress: 0 });
    const [language, setLanguage] = useState<UILanguage>("en");
    const [hovered, setHovered] = useState<PubTarget | null>(null);
    const [sort, setSort] = useState<Sort>("default");
    const [filterOpen, setFilterOpen] = useState(false);
    const [query, setQuery] = useState("");
    const [rotated, setRotated] = useState(false);
    const [panned, setPanned] = useState(false);
    const [pannable, setPannable] = useState(false);
    const [expanded, setExpanded] = useState(false);

    const t = (en: string, zh: string) => (language === "zh" ? zh : en);
    const stations = PUB_STATIONS.filter((station) => items[station].length > 0);
    const hasStations = stations.length > 0;
    const level = view.level;
    const station = view.level === "overview" ? undefined : view.station;
    const index = useMemo(() => (station ? indexStation(items[station], sort) : []), [items, station, sort]);
    const term = query.trim().toLowerCase();
    const rows = useMemo(() => index.filter(({ search }) => search.includes(term)), [index, term]);
    const activeId = view.level !== "overview" ? view.drinkId : undefined;
    const selected = index.find(({ drink }) => drink.id === activeId);
    const activeIndex = selected ? rows.indexOf(selected) : -1;
    const rackSize = station ? PUB_PAGE_SIZE[station] : 1;
    // Sorting and filtering the index keep the physical rack assignments intact.
    const page = Math.floor((selected?.slot ?? 0) / rackSize);
    const inspected = view.level === "inspect" ? selected?.drink : undefined;
    const canRotate = inspected?.station === "fridge";
    const ready = scene.status === "ready";

    function enter(next: PubStationId, input: Activation) {
        if (view.level === "station" && view.station === next) return;
        const first = items[next][0];
        if (!first) return;
        if (input === "keyboard") pendingFocus.current = { control: "drink", id: first.id };
        setSort("default");
        setQuery("");
        setFilterOpen(false);
        setExpanded(false);
        setView({ level: "station", station: next, drinkId: first.id });
    }

    function inspect(drinkId: string, input: Activation) {
        if (!station || !index.some(({ drink }) => drink.id === drinkId) || inspected?.id === drinkId) return;
        if (!rows.some(({ drink }) => drink.id === drinkId)) setQuery("");
        if (!inspected && input === "keyboard") pendingFocus.current = { control: "inspect" };
        setView({ level: "inspect", station, drinkId });
    }

    function exit(input: Activation) {
        if (view.level === "overview") return;
        if (view.level === "inspect") {
            if (input === "keyboard") pendingFocus.current = { control: "drink", id: view.drinkId };
            setExpanded(false);
            setView({ ...view, level: "station" });
            return;
        }
        if (input === "keyboard") pendingFocus.current = { control: "station", id: view.station };
        setView(overview);
    }

    function browse(direction: number) {
        const next = rows[activeIndex + direction];
        if (!next || view.level === "overview") return;
        if (view.level === "station") pendingFocus.current = { control: "drink", id: next.drink.id };
        setView({ ...view, drinkId: next.drink.id });
    }

    function updateFilter(value: string) {
        setQuery(value);
        if (view.level !== "station") return;
        const search = value.trim().toLowerCase();
        if (selected?.search.includes(search)) return;
        const first = index.find((entry) => entry.search.includes(search));
        if (first) setView({ ...view, drinkId: first.drink.id });
    }

    const positionObjects = useEffectEvent(() => {
        const pub = engine.current;
        if (!pub || !station || station === "tap" || level !== "station") return;
        objects.current?.querySelectorAll<HTMLButtonElement>("[data-pub-drink]").forEach((button) => {
            const point = pub.drinkPosition({ station, drinkId: button.dataset.pubDrink });
            if (!point) return;
            const { x, y, scale } = point;
            const board = station === "board";
            button.style.left = `${x}px`;
            button.style.top = `${y}px`;
            button.style.width = `${board ? scale * 0.55 : Math.max(40, scale * 0.078)}px`;
            button.style.height = `${scale * (board ? 0.115 : 0.24)}px`;
        });
    });

    const onPick = useEffectEvent((target: PubTarget | null) => {
        if (!ready || station === "tap") return;
        if (!target) exit("pointer");
        else if (view.level === "overview") enter(target.station, "pointer");
        else if (target.drinkId) inspect(target.drinkId, "pointer");
    });

    const onKey = useEffectEvent((event: KeyboardEvent) => {
        if (!ready || event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
        if (document.querySelector("dialog[open]")) return;

        const focused = event.target instanceof Element ? event.target : null;
        const inFilter = focused !== null && focused === filter.current;
        if (!inFilter && focused?.closest("input, textarea, select, [contenteditable]")) return;

        setTouch(false);
        if (station === "tap" && !/^[1-3]$/.test(event.key)) return;
        if (event.key === "Escape" && view.level !== "overview") {
            event.preventDefault();
            if (view.level === "station" && (query || filterOpen || inFilter)) {
                if (selected) pendingFocus.current = { control: "drink", id: selected.drink.id };
                updateFilter("");
                setFilterOpen(false);
            } else {
                exit("keyboard");
            }
            return;
        }

        if (inFilter) {
            if (event.key === "Enter" && activeIndex >= 0 && selected) {
                event.preventDefault();
                inspect(selected.drink.id, "keyboard");
            }
            return;
        }

        if (/^[1-3]$/.test(event.key)) {
            if (!event.repeat) {
                event.preventDefault();
                enter(PUB_STATIONS[Number(event.key) - 1], "keyboard");
            }
            return;
        }

        if (focused && focused !== document.body && !root.current?.contains(focused)) return;
        const key = event.key.toLowerCase();
        if (view.level === "overview" && hovered && key === "e") {
            event.preventDefault();
            enter(hovered.station, "keyboard");
            return;
        }
        if (view.level !== "overview" && ["w", "a", "s", "d", "arrowup", "arrowdown", "arrowleft", "arrowright"].includes(key)) {
            event.preventDefault();
            engine.current?.highlight(null);
            browse(["w", "a", "arrowup", "arrowleft"].includes(key) ? -1 : 1);
            return;
        }
        if (view.level === "station" && hovered?.drinkId && key === "e") {
            event.preventDefault();
            inspect(hovered.drinkId, "keyboard");
            return;
        }
        if (view.level === "station" && (key === "e" || key === "i") && selected && activeIndex >= 0) {
            event.preventDefault();
            inspect(view.drinkId, "keyboard");
            return;
        }
        if (view.level === "station" && (event.key === "/" || /^\p{L}$/u.test(event.key))) {
            event.preventDefault();
            if (filter.current) filter.current.focus({ preventScroll: true });
            else {
                pendingFocus.current = { control: "filter" };
                setFilterOpen(true);
            }
            if (event.key !== "/" && key !== "f") updateFilter(query + event.key);
        } else if (
            view.level === "station" &&
            event.key === "Enter" &&
            activeIndex >= 0 &&
            (!focused?.closest("button, a") || focused.matches("[data-pub-drink]"))
        ) {
            event.preventDefault();
            inspect(view.drinkId, "keyboard");
        }
    });

    useLayoutEffect(() => {
        const element = canvas.current;
        const { dataset } = document.documentElement;
        if (!hasStations || !element?.isConnected || dataset.collection !== "beer") return;
        const controller = new AbortController();
        const { signal } = controller;
        const motion = matchMedia("(prefers-reduced-motion: reduce)");
        let current: PubEngine | undefined;

        dataset.pubImmersive = "true";

        // A cached preload can still need revalidation when Astro swaps in the font faces.
        void document.fonts.load('800 1em "Barlow Condensed"').catch(() => {});

        function releaseScene() {
            delete dataset.pubImmersive;
            current?.dispose();
            current = undefined;
            engine.current = null;
        }

        function dispose() {
            if (signal.aborted) return;
            controller.abort();
            releaseScene();
        }

        function unavailable() {
            if (signal.aborted) return;
            const focused = root.current?.contains(document.activeElement);
            releaseScene();
            setScene({ status: "unavailable" });
            if (focused) root.current?.closest("main")?.focus({ preventScroll: true });
        }

        function updateLanguage() {
            const next = dataset.uiLanguage === "zh" ? "zh" : "en";
            setLanguage(next);
            current?.setLanguage(next);
            return next;
        }

        document.addEventListener("astro:before-swap", dispose, { once: true, signal });
        document.addEventListener("ui:language-change", updateLanguage, { signal });
        document.addEventListener("keydown", (event) => onKey(event), { signal });
        motion.addEventListener("change", () => current?.setReducedMotion(motion.matches), { signal });
        updateLanguage();

        void (async () => {
            try {
                const { PubEngine } = await import("../../lib/pub/scene/PubEngine");
                if (signal.aborted) return;
                const pub = new PubEngine(
                    element,
                    {
                        onPick: (target) => onPick(target),
                        onStationFrame: () => positionObjects(),
                        onHover: setHovered,
                        onRotate: () => setRotated(true),
                        onPan: () => setPanned(true),
                        onPannableChange: setPannable,
                        onHintPosition: (x, y) => {
                            const marker = promptAnchor.current;
                            if (!marker) return;
                            marker.style.setProperty("--hint-x", `${Math.min(94, Math.max(6, x))}%`);
                            marker.style.setProperty("--hint-y", `${Math.min(80, Math.max(20, y))}%`);
                            marker.dataset.align = x > 54 ? "left" : "right";
                        },
                        onProgress: (progress) => {
                            if (current === pub) setScene({ status: "loading", progress });
                        },
                        onUnavailable: unavailable,
                    },
                    motion.matches,
                );
                current = engine.current = pub;
                updateLanguage();
                await pub.open(items);
                if (current === pub) setScene({ status: "ready" });
            } catch {
                unavailable();
            }
        })();

        return dispose;
    }, [hasStations, items]);

    const inspectId = inspected?.id;
    useLayoutEffect(() => {
        if (!ready) return;
        if (!station) engine.current?.setState(overview);
        else if (inspectId) engine.current?.setState({ level: "inspect", station, page, drinkId: inspectId });
        else engine.current?.setState({ level: "station", station, page });
    }, [ready, station, page, inspectId]);

    useLayoutEffect(() => {
        positionObjects();
    });

    useLayoutEffect(() => {
        const target = pendingFocus.current;
        if (!target) return;
        pendingFocus.current = null;
        let control: HTMLElement | null | undefined;
        if (target.control === "filter") control = filter.current;
        else if (target.control === "inspect") control = close.current;
        else if ("id" in target) {
            control = root.current?.querySelector<HTMLElement>(`[data-pub-${target.control}="${CSS.escape(target.id)}"]`);
        }
        if (!control) return;
        control.focus({ preventScroll: true });
        if (control === document.activeElement && !control.hasAttribute("data-pub-keyboard-focus")) {
            control.setAttribute("data-pub-keyboard-focus", "");
            control.addEventListener("blur", () => control.removeAttribute("data-pub-keyboard-focus"), { once: true });
        }
    });

    useLayoutEffect(() => {
        if (inspectId && dossier.current) dossier.current.scrollTop = 0;
    }, [inspectId]);

    if (!hasStations) return null;
    if (scene.status === "unavailable") {
        return (
            <output className="beer-pub__status" lang={language}>
                {t("The 3D pub couldn’t open. Reload to try again.", "无法打开 3D 酒馆，请刷新重试。")}
            </output>
        );
    }

    const hintTarget = view.level === "overview" ? hovered : null;
    const opening = t("Opening the pub", "正在打开酒馆");
    const progress = scene.status === "loading" ? scene.progress : 1;
    const stationName = station && stationNames[station][language];
    const counter = (
        <span className="beer-pub__counter" aria-live="polite">
            {activeIndex + 1} / {rows.length}
        </span>
    );
    function toggleFilter() {
        if (filterOpen) {
            updateFilter("");
            setFilterOpen(false);
        } else {
            pendingFocus.current = { control: "filter" };
            setFilterOpen(true);
        }
    }
    const extraFacts = inspected?.facts.filter(({ label }) => !["abv", "style", "serve"].includes(label.en.toLowerCase())) ?? [];

    return (
        <div
            ref={root}
            className="beer-pub"
            lang={language}
            data-input={touch ? "touch" : "keys"}
            onPointerDownCapture={(e) => {
                if (e.isPrimary) setTouch(e.pointerType === "touch");
            }}
            onPointerMove={(e) => {
                if (touch && e.pointerType === "mouse") setTouch(false);
            }}
            data-pagefind-ignore="all"
        >
            <div
                className="beer-pub__stage"
                data-ready={ready}
                data-level={station === "tap" ? "tap" : level}
                data-rotating={canRotate}
                data-pannable={ready && pannable}
            >
                <div aria-hidden="true">
                    <canvas ref={canvas} />
                </div>
                <div className="beer-pub__hud" inert={!ready} data-ready={ready}>
                    <div className="beer-pub__scrim beer-pub__scrim--overview" />
                    <div className="beer-pub__scrim beer-pub__scrim--stage" />
                    <div className="beer-pub__scrim beer-pub__scrim--inspect" />

                    <div ref={promptAnchor} className="beer-pub__prompt-anchor" aria-hidden="true" hidden={!hintTarget}>
                        {hintTarget && (
                            <div className="beer-pub__prompt" key={`${hintTarget.station}:${hintTarget.drinkId ?? ""}`}>
                                <span className="beer-pub__prompt-badge">{touch ? <PubIcon name="triangle" /> : "E"}</span>
                                <strong>{stationNames[hintTarget.station][language]}</strong>
                            </div>
                        )}
                    </div>

                    <PubLayer level="overview">
                        {view.level === "overview" && (
                            <div className="beer-pub__overview">
                                {pannable && (
                                    <p className="beer-pub__pan" data-dismissed={panned} aria-hidden={panned}>
                                        {t("Drag to look around", "左右滑动环视酒馆")}
                                    </p>
                                )}
                                <nav className="beer-pub__stations" aria-label={t("Pub stations", "酒馆区域")}>
                                    {stations.map((id) => (
                                        <button
                                            key={id}
                                            type="button"
                                            className="beer-pub__station"
                                            data-pub-station={id}
                                            data-highlighted={hovered?.station === id}
                                            aria-keyshortcuts={String(PUB_STATIONS.indexOf(id) + 1)}
                                            onClick={(event) => enter(id, activation(event))}
                                        >
                                            <b>{stationNames[id][language]}</b>
                                            <kbd>{touch ? "›" : PUB_STATIONS.indexOf(id) + 1}</kbd>
                                        </button>
                                    ))}
                                </nav>
                            </div>
                        )}
                    </PubLayer>

                    {station === "tap" && ready && engine.current && (
                        <TapLine
                            engine={engine.current}
                            drinks={items.tap}
                            session={session}
                            language={language}
                            sourceNote={sourceNote[language]}
                            onExit={exit}
                            notes={TastingNotes}
                        />
                    )}
                    <PubLayer level="station">
                        {view.level === "station" && station !== "tap" && (
                            <>
                                <div className="beer-pub__station-head">
                                    <h2 id="pub-station-heading">
                                        <button
                                            type="button"
                                            className="beer-pub__back"
                                            aria-keyshortcuts="Escape"
                                            onClick={(event) => exit(activation(event))}
                                        >
                                            <PubIcon name="back" />
                                            <span>{stationName}</span>
                                        </button>
                                    </h2>
                                    {filterOpen && counter}
                                    <button type="button" className="beer-pub__filter-toggle" aria-expanded={filterOpen} onClick={toggleFilter}>
                                        {t("Filter", "筛选")}
                                        {!touch && <kbd>F</kbd>}
                                    </button>
                                    {filterOpen && (
                                        <div className="beer-pub__tools">
                                            <fieldset className="beer-pub__sort" aria-label={t("Sort drinks", "酒品排序")}>
                                                <button type="button" aria-pressed={sort === "default"} onClick={() => setSort("default")}>
                                                    {t("Default", "默认")}
                                                </button>
                                                <span aria-hidden="true">/</span>
                                                <button type="button" aria-pressed={sort === "name"} onClick={() => setSort("name")}>
                                                    {t("Name", "名称")}
                                                </button>
                                                <span aria-hidden="true">/</span>
                                                <button type="button" aria-pressed={sort === "abv"} onClick={() => setSort("abv")}>
                                                    {t("ABV", "酒精度")}
                                                </button>
                                            </fieldset>
                                            <input
                                                ref={filter}
                                                className="beer-pub__filter"
                                                type="text"
                                                aria-label={t("Filter drinks", "筛选酒品")}
                                                placeholder={t("Filter", "筛选")}
                                                value={query}
                                                onChange={(event) => updateFilter(event.currentTarget.value)}
                                            />
                                        </div>
                                    )}
                                </div>
                                <section ref={objects} className="beer-pub__objects" data-kind={station} aria-labelledby="pub-station-heading">
                                    {rows
                                        .filter(({ slot }) => Math.floor(slot / rackSize) === page)
                                        .map(({ drink }) => (
                                            <button
                                                key={drink.id}
                                                type="button"
                                                aria-label={drink.title}
                                                aria-current={drink.id === activeId}
                                                tabIndex={drink.id === activeId ? 0 : -1}
                                                data-pub-drink={drink.id}
                                                onPointerMove={(e) => {
                                                    if (e.pointerType !== "mouse" || activeId === drink.id) return;
                                                    objects.current?.querySelector<HTMLButtonElement>("button:focus")?.blur();
                                                    setView({ ...view, drinkId: drink.id });
                                                }}
                                                onClick={(event) => inspect(drink.id, activation(event))}
                                            />
                                        ))}
                                </section>
                                {!rows.length && <output className="beer-pub__empty">{t("No matching drinks", "没有匹配的酒品")}</output>}
                                {!touch && selected && activeIndex >= 0 && (
                                    <nav className="beer-pub__browse" aria-label={t("Controls", "操作")}>
                                        <span>
                                            <b>{t("Browse", "选择")}</b>
                                            <kbd>W</kbd>
                                            <kbd>S</kbd>
                                        </span>
                                        <button type="button" onClick={(event) => inspect(selected.drink.id, activation(event))}>
                                            <b>{t("Details", "详情")}</b>
                                            <kbd>I</kbd>
                                        </button>
                                    </nav>
                                )}
                            </>
                        )}
                    </PubLayer>

                    <PubLayer level="inspect">
                        {inspected && (
                            <>
                                <button
                                    ref={close}
                                    type="button"
                                    className="beer-pub__back beer-pub__close"
                                    aria-keyshortcuts="Escape"
                                    onClick={(event) => exit(activation(event))}
                                >
                                    <PubIcon name="back" /> <span>{stationName}</span>
                                </button>
                                {canRotate && (
                                    <p className="beer-pub__rotate" data-dismissed={rotated} aria-hidden={rotated}>
                                        {t("Drag to rotate", "拖动旋转酒瓶")}
                                    </p>
                                )}
                                <section className="beer-pub__detail" data-expanded={expanded} aria-labelledby="pub-drink-title">
                                    <SheetHandle
                                        expanded={expanded}
                                        setExpanded={setExpanded}
                                        label={expanded ? t("Collapse notes", "收起详情") : t("Expand notes", "展开详情")}
                                    />
                                    <section
                                        ref={dossier}
                                        id="pub-dossier-content"
                                        className="beer-pub__dossier"
                                        data-scroll-container
                                        // biome-ignore lint/a11y/noNoninteractiveTabindex: The independently scrolling dossier needs keyboard focus.
                                        tabIndex={0}
                                        aria-label={t("Drink details", "酒品详情")}
                                    >
                                        <header className="beer-pub__drink-head">
                                            <p className="beer-pub__label">{stationName}</p>
                                            <DrinkTitle drink={inspected} />
                                            {inspected.maker && <p className="beer-pub__maker">{inspected.maker}</p>}
                                        </header>
                                        <dl className="beer-pub__facts">
                                            <div>
                                                <dt className="beer-pub__label">{t("ABV", "酒精度")}</dt>
                                                <dd>{selected?.abv?.[language] ?? t("Not confirmed", "未核实")}</dd>
                                            </div>
                                            <div>
                                                <dt className="beer-pub__label">{t("Style", "类别")}</dt>
                                                <dd>{selected?.style?.[language] ?? "—"}</dd>
                                            </div>
                                            <div>
                                                <dt className="beer-pub__label">{t("Serve", "供应方式")}</dt>
                                                <dd>{serving[inspected.vessel][language]}</dd>
                                            </div>
                                        </dl>
                                        <div className="beer-pub__writing">
                                            <p className="beer-pub__summary">{inspected.summary[language]}</p>
                                            <TastingNotes key={inspected.id} id={inspected.id} title={t("My tasting notes", "我的品饮笔记")} />
                                            {extraFacts.length > 0 && (
                                                <dl className="beer-pub__extra-facts">
                                                    {extraFacts.map(({ label, value }) => (
                                                        <div key={label.en}>
                                                            <dt className="beer-pub__label">{label[language]}</dt>
                                                            <dd>{value[language]}</dd>
                                                        </div>
                                                    ))}
                                                </dl>
                                            )}
                                            {inspected.sources.length > 0 && (
                                                <footer className="beer-pub__sources">
                                                    <p className="beer-pub__source-note">{sourceNote[language]}</p>
                                                    {inspected.sources.map(({ url, label }) => (
                                                        <a key={`${url}:${label.en}`} href={url} target="_blank" rel="noreferrer">
                                                            {label[language].replace(/\s*↗$/, "")} <PubIcon name="external" />
                                                        </a>
                                                    ))}
                                                </footer>
                                            )}
                                        </div>
                                    </section>
                                    <footer className="beer-pub__drink-nav">
                                        {counter}
                                        <div>
                                            <button
                                                type="button"
                                                disabled={activeIndex <= 0}
                                                aria-keyshortcuts="ArrowLeft"
                                                onClick={() => browse(-1)}
                                            >
                                                <b>{t("Prev", "上一款")}</b>
                                                <kbd>{touch ? "‹" : "A"}</kbd>
                                            </button>
                                            <button
                                                type="button"
                                                disabled={activeIndex + 1 >= rows.length}
                                                aria-keyshortcuts="ArrowRight"
                                                onClick={() => browse(1)}
                                            >
                                                <b>{t("Next", "下一款")}</b>
                                                <kbd>{touch ? "›" : "D"}</kbd>
                                            </button>
                                            <button type="button" onClick={(event) => exit(activation(event))}>
                                                <b>{t("Back", "返回")}</b>
                                                <kbd>{touch ? "←" : "Esc"}</kbd>
                                            </button>
                                        </div>
                                    </footer>
                                </section>
                            </>
                        )}
                    </PubLayer>
                </div>

                <div className="beer-pub__curtain" aria-hidden={ready} inert={ready}>
                    <div className="beer-pub__load" role="progressbar" aria-label={opening} aria-valuenow={Math.round(progress * 100)}>
                        <span style={{ transform: `scaleX(${progress})` }} />
                    </div>
                    <span>{opening}</span>
                </div>
            </div>
        </div>
    );
}
