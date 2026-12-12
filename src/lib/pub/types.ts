import type { CollectionEntry } from "astro:content";

type ItemData = CollectionEntry<"collectionItems">["data"];

export const PUB_STATIONS = ["tap", "fridge", "board"] as const;
export type PubStationId = (typeof PUB_STATIONS)[number];
export type PubVesselKind = "tap" | "bottle" | "can" | "glass";
export const PUB_PAGE_SIZE: Record<PubStationId, number> = { tap: 6, fridge: 8, board: 4 };

export type PubDrink = Pick<ItemData, "title" | "maker" | "facts" | "summary" | "sources"> & {
    id: string;
    station: PubStationId;
    vessel: PubVesselKind;
    artwork?: { src: string; crop?: ItemData["crop"] };
    bodyColor?: string;
    accentColor?: string;
    liquidColor?: string;
    canSize?: "330ml" | "440ml" | "500ml";
};

export type PubItems = Record<PubStationId, PubDrink[]>;
export type PubEngineState =
    | { level: "overview" }
    | { level: "station"; station: PubStationId; page: number }
    | { level: "inspect"; station: PubStationId; page: number; drinkId: string };

export type PubTarget = { station: PubStationId; drinkId?: string };
export type PubCallbacks = {
    onPick: (target: PubTarget | null) => void;
    onHover: (target: PubTarget | null) => void;
    onStationFrame: () => void;
    onHintPosition: (x: number, y: number) => void;
    onRotate: () => void;
    onPan: () => void;
    onPannableChange: (pannable: boolean) => void;
    onProgress: (fraction: number) => void;
    onUnavailable: () => void;
};
