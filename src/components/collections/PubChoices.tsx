import { type CSSProperties, type ReactNode, type PointerEvent as ReactPointerEvent, useLayoutEffect, useRef } from "react";
import type { PubDrink } from "../../lib/pub/types";
export function ScrollHint({ label }: { label: string }) {
    return (
        <span className="scroll-hint">
            <b>{label}</b>
            <svg viewBox="0 0 32 28" aria-hidden="true">
                <rect x="2" y="1.5" width="17" height="25" rx="8.5" fill="#fff" stroke="#100f12" strokeWidth="2" />
                <path d="M10.5 6v6" stroke="#121115" strokeWidth="3" strokeLinecap="round" />
                <path d="M22 10l4-5 4 5M22 18l4 5 4-5" fill="none" stroke="white" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
        </span>
    );
}
type Props = {
    drinks: PubDrink[];
    label: string;
    slot: number;
    touch: boolean;
    select: (i: number) => void;
    confirm: () => void;
    fx: (i: number) => ReactNode;
};
export default function PubChoices({ drinks, label, slot, touch, select, confirm, fx }: Props) {
    const swipe = useRef<{ id: number; x: number; y: number } | null>(null);
    const list = useRef<HTMLOListElement>(null);
    useLayoutEffect(() => {
        const menu = list.current;
        if (menu?.contains(document.activeElement) && document.activeElement?.matches('[aria-current="false"]')) {
            menu.querySelector<HTMLButtonElement>('[aria-current="true"]')?.focus({ preventScroll: true });
        }
    });
    const begin = Math.max(0, Math.min(slot - 1, drinks.length - 3));
    function option(i: number) {
        return {
            onPointerCancel: () => {
                swipe.current = null;
            },
            onPointerDown: (e: ReactPointerEvent<HTMLButtonElement>) => {
                if (e.button !== 0 || !e.isPrimary) return;
                e.currentTarget.setPointerCapture(e.pointerId);
                swipe.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
            },
            onPointerUp: (e: ReactPointerEvent<HTMLButtonElement>) => {
                const p = swipe.current;
                if (p?.id !== e.pointerId) return;
                swipe.current = null;
                const dy = e.clientY - p.y;
                if (Math.abs(dy) > 19) select(slot - Math.sign(dy));
                else if (Math.abs(e.clientX - p.x) < 25) i === slot ? confirm() : select(i);
            },
            onClick: (e: React.MouseEvent) => {
                if (!e.detail) i === slot ? confirm() : select(i);
            },
        };
    }

    return (
        <>
            <div className="hot">
                {drinks.map((d, i) => (
                    <button
                        type="button"
                        key={d.id}
                        tabIndex={-1}
                        data-lit={slot === i}
                        aria-label={`${d.maker} ${d.title}`}
                        aria-pressed={slot === i}
                        {...option(i)}
                    />
                ))}
            </div>
            <ol ref={list} className="choices" aria-label={label} style={{ "--first": begin, "--last": drinks.length - 1 - begin } as CSSProperties}>
                {drinks.map((d, i) => {
                    const active = i === slot;
                    const dim = i < begin || i > begin + 2;
                    return (
                        <li key={d.id} style={{ "--row": i - begin } as CSSProperties}>
                            <button
                                type="button"
                                tabIndex={active ? 0 : -1}
                                aria-current={active}
                                data-pub-drink={d.id}
                                data-mounted="true"
                                className={`drink${dim ? " dim" : ""}`}
                                {...option(i)}
                            >
                                <i aria-hidden="true" className="pip">
                                    {active && (touch ? "›" : "E")}
                                </i>
                                {fx(i)}
                                <b>{d.title}</b>
                            </button>
                        </li>
                    );
                })}
            </ol>
        </>
    );
}
